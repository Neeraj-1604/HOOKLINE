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
  const succeeded = result.error === null;
  let status = "pending";
  let delayMs = null;
  if (succeeded) {
    status = "delivered";
  } else if (attemptNumber >= maxAttempts) {
    status = "dead";
  } else {
    delayMs = computeBackoffMs(attemptNumber);
  }

  const recorded = await client.query(
    `WITH updated AS (
       UPDATE deliveries
       SET status = $4,
           attempts_count = $3,
           next_attempt_at = COALESCE(now() + ($5::int * interval '1 millisecond'), next_attempt_at),
           locked_until = NULL
       WHERE id = $1 AND status = 'pending' AND locked_until = $2::timestamptz
       RETURNING id, attempts_count
     )
     INSERT INTO delivery_attempts
       (delivery_id, attempt_number, response_status, error, duration_ms)
     SELECT id, attempts_count, $6, $7, $8 FROM updated`,
    [
      delivery.id,
      delivery.locked_until,
      attemptNumber,
      status,
      delayMs,
      result.status,
      result.error,
      result.durationMs,
    ]
  );
  if (recorded.rowCount === 0) return;

  if (succeeded) {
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
