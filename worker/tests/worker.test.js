import "./setup.js";

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";

import { computeBackoffMs } from "../src/backoff.js";
import { processBatch } from "../src/batch.js";
import { claimDeliveries } from "../src/claim.js";
import { pool } from "../src/db.js";
import { saveResult } from "../src/deliver.js";
import { signWebhook, verifyWebhook } from "../src/sign.js";

let receiver; // a fake customer server
let receivedIds; // event ids it has received
let receivedRequests; // full headers + raw body for signature checks
let replyStatus; // what it answers with

before(async () => {
  receiver = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    receivedIds.push(JSON.parse(body).id);
    receivedRequests.push({ headers: req.headers, rawBody: body });
    res.writeHead(replyStatus).end();
  });
  await new Promise((resolve) => receiver.listen(0, resolve));
});

beforeEach(async () => {
  receivedIds = [];
  receivedRequests = [];
  replyStatus = 200;
  await pool.query("TRUNCATE tenants CASCADE");
});

after(async () => {
  receiver.close();
  await pool.end();
});

async function createDeliveries(count) {
  const url = `http://localhost:${receiver.address().port}`;
  await pool.query(
    `WITH t AS (INSERT INTO tenants (name) VALUES ('ShopCo') RETURNING id),
     ep AS (INSERT INTO endpoints (tenant_id, url, secret, event_types)
            SELECT id, $1, 'secret', '{order.paid}' FROM t RETURNING id),
     ev AS (INSERT INTO events (tenant_id, type, payload)
            SELECT id, 'order.paid', '{"order_id": 42}' FROM t, generate_series(1, $2::int)
            RETURNING id)
     INSERT INTO deliveries (event_id, endpoint_id) SELECT ev.id, ep.id FROM ev, ep`,
    [url, count]
  );
}

test("two workers never claim the same row", async () => {
  await createDeliveries(20);
  const workerA = await pool.connect();
  const workerB = await pool.connect();
  try {
    await workerA.query("BEGIN");
    await workerB.query("BEGIN");

    const a = await claimDeliveries(workerA, 10);
    const b = await claimDeliveries(workerB, 10);

    const ids = new Set([...a, ...b].map((row) => row.id));
    assert.equal(ids.size, 20);
  } finally {
    await workerA.query("ROLLBACK");
    await workerB.query("ROLLBACK");
    workerA.release();
    workerB.release();
  }
});

test("four workers together send each webhook once", async () => {
  await createDeliveries(40);

  await Promise.all([1, 2, 3, 4].map(() => processBatch(10)));

  assert.equal(receivedIds.length, 40);
  assert.equal(new Set(receivedIds).size, 40);
  const { rows } = await pool.query("SELECT status, attempts_count FROM deliveries");
  assert.ok(rows.every((row) => row.status === "delivered" && row.attempts_count === 1));
});

test("a failed result write does not roll back other deliveries in the batch", async () => {
  await createDeliveries(2);
  const { rows: [delivery] } = await pool.query("SELECT id FROM deliveries LIMIT 1");
  await pool.query("UPDATE deliveries SET attempts_count = 1 WHERE id = $1", [delivery.id]);
  await pool.query(
    "ALTER TABLE delivery_attempts ADD CONSTRAINT only_first_attempt CHECK (attempt_number = 1)"
  );

  try {
    await assert.rejects(processBatch(2), { code: "23514" });
  } finally {
    await pool.query("ALTER TABLE delivery_attempts DROP CONSTRAINT only_first_attempt");
  }

  const { rows } = await pool.query(
    "SELECT status, attempts_count, locked_until IS NULL AS unlocked FROM deliveries ORDER BY status"
  );
  assert.deepEqual(rows, [
    { status: "delivered", attempts_count: 1, unlocked: true },
    { status: "pending", attempts_count: 1, unlocked: false },
  ]);
  const attempts = await pool.query("SELECT attempt_number FROM delivery_attempts");
  assert.deepEqual(attempts.rows, [{ attempt_number: 1 }]);
});

test("a failed delivery stays pending and is tried later", async () => {
  await createDeliveries(1);
  replyStatus = 500;

  await processBatch(10);
  await processBatch(10); // not due yet, so this sends nothing

  assert.equal(receivedIds.length, 1);
  const delivery = await pool.query(
    "SELECT status, attempts_count, next_attempt_at > now() AS later FROM deliveries"
  );
  assert.deepEqual(delivery.rows, [{ status: "pending", attempts_count: 1, later: true }]);
  const attempt = await pool.query("SELECT response_status, error FROM delivery_attempts");
  assert.deepEqual(attempt.rows, [{ response_status: 500, error: "HTTP 500" }]);
});

test("skips rows with an active lease and recovers rows with an expired lease", async () => {
  await createDeliveries(2);
  const { rows } = await pool.query("SELECT id FROM deliveries ORDER BY id");
  const [activeId, expiredId] = rows.map((row) => row.id);

  await pool.query("UPDATE deliveries SET locked_until = now() + interval '30 seconds' WHERE id = $1", [activeId]);
  await pool.query("UPDATE deliveries SET locked_until = now() - interval '1 second' WHERE id = $1", [expiredId]);

  const handled = await processBatch(10);

  assert.equal(handled, 1);
  assert.equal(receivedIds.length, 1);

  const after = await pool.query(
    "SELECT id, status, locked_until IS NULL AS unlocked FROM deliveries ORDER BY id"
  );
  assert.deepEqual(after.rows, [
    { id: activeId, status: "pending", unlocked: false },
    { id: expiredId, status: "delivered", unlocked: true },
  ]);
});

test("stale worker cannot overwrite a row reclaimed by another worker", async () => {
  await createDeliveries(1);

  const clientA = await pool.connect();
  const [stale] = await claimDeliveries(clientA, 1, 1); // 1ms lease
  clientA.release();

  await new Promise((resolve) => setTimeout(resolve, 20)); // let lease expire

  const clientB = await pool.connect();
  const [fresh] = await claimDeliveries(clientB, 1, 30_000);
  clientB.release();

  assert.equal(stale.id, fresh.id);
  assert.notEqual(stale.locked_until, fresh.locked_until);

  const client = await pool.connect();
  await saveResult(client, stale, { status: 500, error: "HTTP 500", durationMs: 50 });
  client.release();

  const { rows } = await pool.query(
    "SELECT status, attempts_count, locked_until::text AS locked_until FROM deliveries WHERE id = $1",
    [fresh.id]
  );
  assert.deepEqual(rows, [{ status: "pending", attempts_count: 0, locked_until: fresh.locked_until }]);
  const attempts = await pool.query("SELECT id FROM delivery_attempts WHERE delivery_id = $1", [fresh.id]);
  assert.equal(attempts.rowCount, 0);
});

test("computeBackoffMs doubles up to the cap and applies equal jitter", () => {
  const opts = { baseDelayMs: 5_000, maxDelayMs: 20_000 };

  assert.equal(computeBackoffMs(1, { ...opts, random: () => 0 }), 2_500);
  assert.equal(computeBackoffMs(2, { ...opts, random: () => 0 }), 5_000);
  assert.equal(computeBackoffMs(3, { ...opts, random: () => 0 }), 10_000);
  assert.equal(computeBackoffMs(4, { ...opts, random: () => 0 }), 10_000); // capped at 20s
  assert.equal(computeBackoffMs(1, { ...opts, random: () => 0.5 }), 3_750);
  assert.equal(computeBackoffMs(1000, { ...opts, random: () => 0.9999 }), 19_999);
});

test("moves a delivery to dead after max attempts and stops retrying it", async () => {
  await createDeliveries(1);
  await pool.query("UPDATE deliveries SET attempts_count = 4");
  replyStatus = 500;

  await processBatch(10);
  await processBatch(10); // dead rows are never claimed again

  assert.equal(receivedIds.length, 1);
  const { rows } = await pool.query(
    "SELECT status, attempts_count, locked_until IS NULL AS unlocked FROM deliveries"
  );
  assert.deepEqual(rows, [{ status: "dead", attempts_count: 5, unlocked: true }]);
  const attempt = await pool.query("SELECT attempt_number, response_status, error FROM delivery_attempts");
  assert.deepEqual(attempt.rows, [{ attempt_number: 5, response_status: 500, error: "HTTP 500" }]);
});

test("signWebhook and verifyWebhook detect tampering and wrong secrets", () => {
  const sig = signWebhook("whsec_test", "1700000000", '{"order_id":42}');

  assert.ok(sig.startsWith("v1="));
  assert.equal(verifyWebhook("whsec_test", "1700000000", '{"order_id":42}', sig), true);
  assert.equal(verifyWebhook("whsec_test", "1700000000", '{"order_id":99}', sig), false);
  assert.equal(verifyWebhook("whsec_test", "1700000001", '{"order_id":42}', sig), false);
  assert.equal(verifyWebhook("whsec_wrong", "1700000000", '{"order_id":42}', sig), false);
  assert.equal(verifyWebhook("whsec_test", "1700000000", '{"order_id":42}', "bad"), false);
});

test("sends signed webhook headers matching the exact raw body", async () => {
  await createDeliveries(1);

  await processBatch(10);

  assert.equal(receivedRequests.length, 1);
  const { headers, rawBody } = receivedRequests[0];
  const eventId = headers["x-hookline-event-id"];
  const timestamp = headers["x-hookline-timestamp"];
  const signature = headers["x-hookline-signature"];

  assert.equal(eventId, JSON.parse(rawBody).id);
  assert.ok(/^\d+$/.test(timestamp));
  assert.ok(signature.startsWith("v1="));
  assert.equal(verifyWebhook("secret", timestamp, rawBody, signature), true);
  assert.equal(verifyWebhook("secret", timestamp, rawBody + " ", signature), false);
});

test("worker shuts down cleanly on SIGTERM without waiting for the full poll interval", async () => {
  const child = spawn(process.execPath, ["src/index.js"], {
    env: { ...process.env, WORKER_POLL_INTERVAL_MS: "60000" },
  });

  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk.toString();
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Worker did not start in time")), 5_000);
    child.stdout.on("data", () => {
      if (output.includes("Worker started:")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  // Give the worker a moment to enter sleep(), then ask it to shut down.
  await new Promise((resolve) => setTimeout(resolve, 100));
  const startedShutdownAt = Date.now();
  child.kill("SIGTERM");

  const [code] = await new Promise((resolve) => child.once("close", (...args) => resolve(args)));
  const elapsedMs = Date.now() - startedShutdownAt;

  assert.equal(code, 0);
  assert.ok(elapsedMs < 5_000, `Expected quick shutdown, took ${elapsedMs}ms`);
  assert.ok(output.includes("Worker shut down cleanly"));
});

test("lost acknowledgement retries with same event ID and idempotent receiver records one effect", async () => {
  const processedEventIds = new Set();
  const seenEventIds = [];
  let sideEffectsCount = 0;

  const demoReceiver = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const eventId = req.headers["x-hookline-event-id"];
    assert.equal(eventId, JSON.parse(body).id);
    seenEventIds.push(eventId);

    const isFirstTime = !processedEventIds.has(eventId);
    if (isFirstTime) {
      processedEventIds.add(eventId);
      sideEffectsCount += 1;
      // Simulate losing the response after the receiver already applied the effect.
      req.socket.destroy();
      return;
    }

    res.writeHead(200).end();
  });
  await new Promise((resolve) => demoReceiver.listen(0, resolve));

  try {
    const url = `http://localhost:${demoReceiver.address().port}`;
    await pool.query(
      `WITH t AS (INSERT INTO tenants (name) VALUES ('ShopCo') RETURNING id),
       ep AS (INSERT INTO endpoints (tenant_id, url, secret, event_types)
              SELECT id, $1, 'secret', '{order.paid}' FROM t RETURNING id),
       ev AS (INSERT INTO events (tenant_id, type, payload)
              SELECT id, 'order.paid', '{"order_id": 99}' FROM t RETURNING id)
       INSERT INTO deliveries (event_id, endpoint_id) SELECT ev.id, ep.id FROM ev, ep`,
      [url]
    );

    // Attempt 1: receiver applies the effect, then drops connection before replying.
    await processBatch(10);
    assert.equal(sideEffectsCount, 1);

    // Fast-forward backoff timer so the retry runs immediately in this test.
    await pool.query("UPDATE deliveries SET next_attempt_at = now()");

    // Attempt 2: worker retries with the same event ID; receiver deduplicates and acks 200.
    await processBatch(10);

    assert.equal(seenEventIds.length, 2);
    assert.equal(seenEventIds[0], seenEventIds[1]);
    assert.equal(sideEffectsCount, 1);

    const delivery = await pool.query(
      "SELECT status, attempts_count, locked_until IS NULL AS unlocked FROM deliveries"
    );
    assert.deepEqual(delivery.rows, [{ status: "delivered", attempts_count: 2, unlocked: true }]);

    const attempts = await pool.query(
      "SELECT attempt_number, response_status, error FROM delivery_attempts ORDER BY attempt_number"
    );
    assert.equal(attempts.rows.length, 2);
    assert.equal(attempts.rows[0].attempt_number, 1);
    assert.equal(attempts.rows[0].response_status, null);
    assert.ok(attempts.rows[0].error);
    assert.deepEqual(attempts.rows[1], {
      attempt_number: 2,
      response_status: 200,
      error: null,
    });
  } finally {
    demoReceiver.close();
  }
});

test("circuit breaker opens after 5 consecutive failures and skips pending deliveries", async () => {
  await createDeliveries(6);
  replyStatus = 500;

  // Send 5 failures sequentially so the breaker trips on the 5th.
  for (let i = 0; i < 5; i++) {
    await processBatch(1);
  }

  const ep = await pool.query(
    "SELECT circuit_state, consecutive_failures, circuit_open_until > now() AS cooling_down FROM endpoints"
  );
  assert.deepEqual(ep.rows, [
    { circuit_state: "open", consecutive_failures: 5, cooling_down: true },
  ]);

  // The 6th delivery stays untouched while the circuit is open.
  const handled = await processBatch(10);
  assert.equal(handled, 0);
  assert.equal(receivedIds.length, 5);
});

test("half_open sends one probe: failed probe re-opens, successful probe closes circuit", async () => {
  await createDeliveries(2);
  await pool.query(
    `UPDATE endpoints
     SET circuit_state = 'open',
         consecutive_failures = 5,
         circuit_open_until = now() - interval '1 second'`
  );

  // 1) Cooldown expired -> only 1 probe is sent; it fails, so the breaker re-opens.
  replyStatus = 500;
  const firstHandled = await processBatch(10);
  assert.equal(firstHandled, 1);

  let ep = await pool.query(
    "SELECT circuit_state, circuit_open_until > now() AS cooling_down FROM endpoints"
  );
  assert.deepEqual(ep.rows, [{ circuit_state: "open", cooling_down: true }]);

  // 2) Cooldown expires again -> 1 probe succeeds, closing the circuit so remaining rows deliver.
  await pool.query("UPDATE endpoints SET circuit_open_until = now() - interval '1 second'");
  await pool.query("UPDATE deliveries SET next_attempt_at = now()");
  replyStatus = 200;

  await processBatch(10); // sends 1 probe, closes circuit
  ep = await pool.query(
    "SELECT circuit_state, consecutive_failures, circuit_open_until IS NULL AS cleared FROM endpoints"
  );
  assert.deepEqual(ep.rows, [{ circuit_state: "closed", consecutive_failures: 0, cleared: true }]);

  await processBatch(10); // delivers the remaining row normally
  const delivered = await pool.query("SELECT COUNT(*)::int AS count FROM deliveries WHERE status = 'delivered'");
  assert.equal(delivered.rows[0].count, 2);
});
