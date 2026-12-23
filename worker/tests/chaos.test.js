import "./setup.js";

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { after, beforeEach, test } from "node:test";

import { pool } from "../src/db.js";

function spawnWorker() {
  const child = spawn(process.execPath, ["src/index.js"], {
    env: {
      ...process.env,
      WORKER_POLL_INTERVAL_MS: "200",
      WORKER_BATCH_SIZE: "10",
    },
  });
  return child;
}

async function waitForExit(child, timeoutMs = 5_000) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { code: child.exitCode, signal: child.signalCode };
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Worker did not exit in time")), timeoutMs);
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

beforeEach(async () => {
  await pool.query("TRUNCATE tenants CASCADE");
});

after(async () => {
  await pool.end();
});

test("SIGKILL mid-flight leaves rows leased; surviving worker recovers all with one effect each", async () => {
  const processedEventIds = new Set();
  let sideEffectsCount = 0;
  let totalHttpHits = 0;
  let releaseWorkerAHit;
  const firstRequestArrived = new Promise((resolve) => {
    releaseWorkerAHit = resolve;
  });
  let workerKilled = false;

  const demoReceiver = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const eventId = req.headers["x-hookline-event-id"];
    totalHttpHits += 1;

    if (!processedEventIds.has(eventId)) {
      processedEventIds.add(eventId);
      sideEffectsCount += 1;
    }

    if (!workerKilled) {
      // Hold the response open so we can SIGKILL Worker A mid-flight.
      releaseWorkerAHit();
      return;
    }

    res.writeHead(200).end();
  });
  await new Promise((resolve) => demoReceiver.listen(0, resolve));

  let workerA;
  let workerB;
  try {
    const url = `http://localhost:${demoReceiver.address().port}`;
    await pool.query(
      `WITH t AS (INSERT INTO tenants (name) VALUES ('ChaosCo') RETURNING id),
       ep AS (INSERT INTO endpoints (tenant_id, url, secret, event_types)
              SELECT id, $1, 'secret', '{order.paid}' FROM t RETURNING id),
       ev AS (INSERT INTO events (tenant_id, type, payload)
              SELECT id, 'order.paid', '{"order_id": 1}' FROM t, generate_series(1, 3)
              RETURNING id)
       INSERT INTO deliveries (event_id, endpoint_id) SELECT ev.id, ep.id FROM ev, ep`,
      [url]
    );

    // 1) Start Worker A and wait until at least one webhook reaches the receiver.
    workerA = spawnWorker();
    await firstRequestArrived;

    // 2) Hard-kill Worker A with SIGKILL (simulates sudden crash / power cut).
    workerKilled = true;
    workerA.kill("SIGKILL");
    const exitA = await waitForExit(workerA);
    assert.equal(exitA.signal, "SIGKILL");

    // Confirm rows are still pending with an active lease left behind by the dead worker.
    const stuck = await pool.query(
      "SELECT COUNT(*)::int AS count FROM deliveries WHERE status = 'pending' AND locked_until > now()"
    );
    assert.equal(stuck.rows[0].count, 3);

    // 3) Fast-forward the 30s lease expiry so the test finishes immediately.
    await pool.query("UPDATE deliveries SET locked_until = now() - interval '1 second'");

    // 4) Start surviving Worker B and wait for all 3 deliveries to finish.
    workerB = spawnWorker();
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const { rows } = await pool.query(
        "SELECT COUNT(*)::int AS count FROM deliveries WHERE status = 'delivered' AND locked_until IS NULL"
      );
      if (rows[0].count === 3) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    workerB.kill("SIGTERM");
    const exitB = await waitForExit(workerB);
    assert.equal(exitB.code, 0);

    // 5) Prove 0 lost events, retries happened, and receiver recorded exactly 1 effect per event.
    assert.equal(processedEventIds.size, 3);
    assert.equal(sideEffectsCount, 3);
    assert.ok(totalHttpHits >= 4, `Expected at least 4 HTTP hits (with retry), got ${totalHttpHits}`);

    const finalRows = await pool.query(
      "SELECT COUNT(*)::int AS count FROM deliveries WHERE status = 'delivered' AND locked_until IS NULL"
    );
    assert.equal(finalRows.rows[0].count, 3);
  } finally {
    if (workerA && workerA.exitCode === null && workerA.signalCode === null) workerA.kill("SIGKILL");
    if (workerB && workerB.exitCode === null && workerB.signalCode === null) workerB.kill("SIGKILL");
    demoReceiver.closeAllConnections?.();
    demoReceiver.close();
  }
});
