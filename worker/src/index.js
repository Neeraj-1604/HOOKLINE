import { setTimeout as sleep } from "node:timers/promises";

import { processBatch } from "./batch.js";

const pollIntervalMs = Number(process.env.WORKER_POLL_INTERVAL_MS ?? 2000);
const batchSize = Number(process.env.WORKER_BATCH_SIZE ?? 10);

console.log(`Worker started: polling every ${pollIntervalMs}ms, batch size ${batchSize}`);

while (true) {
  let handled = 0;
  try {
    handled = await processBatch(batchSize);
    if (handled > 0) console.log(`Handled ${handled} deliveries`);
  } catch (error) {
    console.error("Batch failed:", error.message);
  }
  // A full batch means there is probably more waiting, so don't sleep.
  if (handled < batchSize) await sleep(pollIntervalMs);
}
