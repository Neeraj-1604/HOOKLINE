import { claimDeliveries } from "./claim.js";
import { pool } from "./db.js";
import { saveResult, sendWebhook } from "./deliver.js";

// Claim, send and save one batch. Returns how many deliveries were handled.
export async function processBatch(limit) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const deliveries = await claimDeliveries(client, limit);
    const results = await Promise.all(deliveries.map(sendWebhook));
    for (const [i, delivery] of deliveries.entries()) {
      await saveResult(client, delivery, results[i]);
    }
    await client.query("COMMIT");
    client.release();
    return deliveries.length;
  } catch (error) {
    client.release(error); // closes the connection, so Postgres rolls back
    throw error;
  }
}
