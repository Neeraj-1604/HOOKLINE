import "./setup.js";

import assert from "node:assert/strict";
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
