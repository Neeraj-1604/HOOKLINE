import { claimDeliveries, DEFAULT_LEASE_MS } from "./claim.js";
import { pool } from "./db.js";
import { saveResult, sendWebhook } from "./deliver.js";

async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    client.release();
    return result;
  } catch (error) {
    client.release(error); // closes the connection, so Postgres rolls back
    throw error;
  }
}

// Claim in a short tx, send HTTP with no DB connection held, then save in a short tx.
export async function processBatch(limit, leaseMs = DEFAULT_LEASE_MS) {
  const deliveries = await withTransaction((client) =>
    claimDeliveries(client, limit, leaseMs)
  );
  if (deliveries.length === 0) return 0;

  const results = await Promise.allSettled(
    deliveries.map(async (delivery) => {
      const result = await sendWebhook(delivery);
      await withTransaction((client) => saveResult(client, delivery, result));
    })
  );
  const failure = results.find((result) => result.status === "rejected");
  if (failure) throw failure.reason;

  return deliveries.length;
}
