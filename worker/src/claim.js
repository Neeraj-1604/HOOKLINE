export const DEFAULT_LEASE_MS = 30_000;

const CLAIM_SQL = `
  WITH picked AS (
    SELECT d.id
    FROM deliveries d
    JOIN endpoints ep ON ep.id = d.endpoint_id
    WHERE d.status = 'pending'
      AND d.next_attempt_at <= now()
      AND (d.locked_until IS NULL OR d.locked_until <= now())
      AND ep.active
      AND ep.circuit_state = 'closed'
    ORDER BY d.next_attempt_at
    LIMIT $1
    FOR UPDATE OF d SKIP LOCKED
  )
  UPDATE deliveries d
  SET locked_until = now() + ($2::int * interval '1 millisecond')
  FROM picked, events e, endpoints ep
  WHERE d.id = picked.id
    AND e.id = d.event_id
    AND ep.id = d.endpoint_id
  RETURNING d.id, d.endpoint_id, d.attempts_count, d.locked_until::text AS locked_until,
            ep.url, ep.secret, e.id AS event_id, e.type, e.payload, e.created_at
`;

// After an open circuit cools down (or a half_open probe lease expires), allow exactly one probe.
const PROBE_SQL = `
  WITH probe_endpoint AS (
    SELECT ep.id
    FROM endpoints ep
    WHERE ep.active
      AND ep.circuit_state IN ('open', 'half_open')
      AND ep.circuit_open_until <= now()
      AND EXISTS (
        SELECT 1
        FROM deliveries d
        WHERE d.endpoint_id = ep.id
          AND d.status = 'pending'
          AND d.next_attempt_at <= now()
          AND (d.locked_until IS NULL OR d.locked_until <= now())
      )
    ORDER BY ep.circuit_open_until
    LIMIT 1
    FOR UPDATE OF ep SKIP LOCKED
  ),
  opened_probe AS (
    UPDATE endpoints ep
    SET circuit_state = 'half_open',
        circuit_open_until = now() + ($1::int * interval '1 millisecond')
    FROM probe_endpoint
    WHERE ep.id = probe_endpoint.id
    RETURNING ep.id
  ),
  picked AS (
    SELECT d.id
    FROM deliveries d
    JOIN opened_probe op ON op.id = d.endpoint_id
    WHERE d.status = 'pending'
      AND d.next_attempt_at <= now()
      AND (d.locked_until IS NULL OR d.locked_until <= now())
    ORDER BY d.next_attempt_at
    LIMIT 1
    FOR UPDATE OF d SKIP LOCKED
  )
  UPDATE deliveries d
  SET locked_until = now() + ($1::int * interval '1 millisecond')
  FROM picked, events e, endpoints ep
  WHERE d.id = picked.id
    AND e.id = d.event_id
    AND ep.id = d.endpoint_id
  RETURNING d.id, d.endpoint_id, d.attempts_count, d.locked_until::text AS locked_until,
            ep.url, ep.secret, e.id AS event_id, e.type, e.payload, e.created_at
`;

// Must run inside a short transaction: sets locked_until so the lease survives COMMIT.
export async function claimDeliveries(client, limit, leaseMs = DEFAULT_LEASE_MS) {
  const { rows } = await client.query(CLAIM_SQL, [limit, leaseMs]);
  if (rows.length >= limit) return rows;

  const probe = await client.query(PROBE_SQL, [leaseMs]);
  return probe.rows.length > 0 ? [...rows, ...probe.rows] : rows;
}
