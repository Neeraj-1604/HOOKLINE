const CLAIM_SQL = `
  SELECT d.id, d.attempts_count, ep.url,
         e.id AS event_id, e.type, e.payload, e.created_at
  FROM deliveries d
  JOIN events e ON e.id = d.event_id
  JOIN endpoints ep ON ep.id = d.endpoint_id
  WHERE d.status = 'pending'
    AND d.next_attempt_at <= now()
    AND ep.active
  ORDER BY d.next_attempt_at
  LIMIT $1
  FOR UPDATE OF d SKIP LOCKED
`;

// Must run inside a transaction: the rows stay locked until COMMIT or ROLLBACK.
export async function claimDeliveries(client, limit) {
  const { rows } = await client.query(CLAIM_SQL, [limit]);
  return rows;
}
