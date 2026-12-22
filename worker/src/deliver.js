import { computeBackoffMs } from "./backoff.js";
import { signWebhook } from "./sign.js";

const TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_ATTEMPTS = 5;
export const DEFAULT_CIRCUIT_FAILURE_THRESHOLD = 5;
export const DEFAULT_CIRCUIT_COOLDOWN_MS = 60_000;

export async function sendWebhook(delivery) {
  const startedAt = Date.now();
  let status = null;
  let error = null;

  try {
    const rawBody = JSON.stringify({
      id: delivery.event_id,
      type: delivery.type,
      created_at: delivery.created_at,
      payload: delivery.payload,
    });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = signWebhook(delivery.secret, timestamp, rawBody);

    const response = await fetch(delivery.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Hookline-Event-Id": delivery.event_id,
        "X-Hookline-Timestamp": timestamp,
        "X-Hookline-Signature": signature,
      },
      body: rawBody,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    status = response.status;
    await response.body?.cancel();
    if (!response.ok) error = `HTTP ${status}`;
  } catch (err) {
    error = err.cause?.message || err.message;
  }

  return { status, error, durationMs: Date.now() - startedAt };
}

export async function saveResult(
  client,
  delivery,
  result,
  {
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    failureThreshold = DEFAULT_CIRCUIT_FAILURE_THRESHOLD,
    cooldownMs = DEFAULT_CIRCUIT_COOLDOWN_MS,
  } = {}
) {
  const attemptNumber = delivery.attempts_count + 1;

  await client.query(
    `INSERT INTO delivery_attempts
       (delivery_id, attempt_number, response_status, error, duration_ms)
     VALUES ($1, $2, $3, $4, $5)`,
    [delivery.id, attemptNumber, result.status, result.error, result.durationMs]
  );

  let updated;
  if (result.error === null) {
    updated = await client.query(
      `UPDATE deliveries
       SET status = 'delivered', attempts_count = $2, locked_until = NULL
       WHERE id = $1 AND status = 'pending' AND locked_until = $3::timestamptz`,
      [delivery.id, attemptNumber, delivery.locked_until]
    );
  } else if (attemptNumber >= maxAttempts) {
    updated = await client.query(
      `UPDATE deliveries
       SET status = 'dead', attempts_count = $2, locked_until = NULL
       WHERE id = $1 AND status = 'pending' AND locked_until = $3::timestamptz`,
      [delivery.id, attemptNumber, delivery.locked_until]
    );
  } else {
    const delayMs = computeBackoffMs(attemptNumber);
    updated = await client.query(
      `UPDATE deliveries
       SET attempts_count = $2,
           next_attempt_at = now() + ($3::int * interval '1 millisecond'),
           locked_until = NULL
       WHERE id = $1 AND status = 'pending' AND locked_until = $4::timestamptz`,
      [delivery.id, attemptNumber, delayMs, delivery.locked_until]
    );
  }

  // Only update the endpoint circuit breaker if this worker still owned the lease.
  if (updated.rowCount === 0) return;

  if (result.error === null) {
    await client.query(
      `UPDATE endpoints
       SET circuit_state = 'closed',
           consecutive_failures = 0,
           circuit_open_until = NULL
       WHERE id = $1`,
      [delivery.endpoint_id]
    );
  } else {
    await client.query(
      `UPDATE endpoints
       SET consecutive_failures = consecutive_failures + 1,
           circuit_state = CASE
             WHEN circuit_state = 'half_open'
                  OR consecutive_failures + 1 >= $2::int
             THEN 'open'
             ELSE 'closed'
           END,
           circuit_open_until = CASE
             WHEN circuit_state = 'half_open'
                  OR consecutive_failures + 1 >= $2::int
             THEN now() + ($3::int * interval '1 millisecond')
             ELSE NULL
           END
       WHERE id = $1`,
      [delivery.endpoint_id, failureThreshold, cooldownMs]
    );
  }
}
