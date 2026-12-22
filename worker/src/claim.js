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
  RETURNING d.id, d.attempts_count, d.locked_until::text AS locked_until,
            ep.url, ep.secret, e.id AS event_id, e.type, e.payload, e.created_at
`;

// Must run inside a short transaction: sets locked_until so the lease survives COMMIT.
export async function claimDeliveries(client, limit, leaseMs = DEFAULT_LEASE_MS) {
  const { rows } = await client.query(CLAIM_SQL, [limit, leaseMs]);
  return rows;
}
