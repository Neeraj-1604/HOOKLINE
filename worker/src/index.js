import { setTimeout as sleep } from "node:timers/promises";

import { processBatch } from "./batch.js";
import { pool } from "./db.js";

const pollIntervalMs = Number(process.env.WORKER_POLL_INTERVAL_MS ?? 2000);
const batchSize = Number(process.env.WORKER_BATCH_SIZE ?? 10);

const stopController = new AbortController();
let shuttingDown = false;

function requestShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}, shutting down after current batch...`);
  stopController.abort();
}

process.on("SIGTERM", () => requestShutdown("SIGTERM"));
process.on("SIGINT", () => requestShutdown("SIGINT"));

console.log(`Worker started: polling every ${pollIntervalMs}ms, batch size ${batchSize}`);

while (!shuttingDown) {
  let handled = 0;
  try {
    handled = await processBatch(batchSize);
    if (handled > 0) console.log(`Handled ${handled} deliveries`);
  } catch (error) {
    console.error("Batch failed:", error.message);
  }
  // A full batch means there is probably more waiting, so don't sleep.
  if (shuttingDown || handled >= batchSize) continue;

  try {
    await sleep(pollIntervalMs, undefined, { signal: stopController.signal });
  } catch (error) {
    if (error.name !== "AbortError") throw error;
  }
}

await pool.end();
console.log("Worker shut down cleanly");
