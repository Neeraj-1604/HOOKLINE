import "./setup.js";

import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";

import { processBatch } from "../src/batch.js";
import { claimDeliveries } from "../src/claim.js";
import { pool } from "../src/db.js";

let receiver; // a fake customer server
let receivedIds; // event ids it has received
let replyStatus; // what it answers with

before(async () => {
  receiver = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    receivedIds.push(JSON.parse(body).id);
    res.writeHead(replyStatus).end();
  });
  await new Promise((resolve) => receiver.listen(0, resolve));
});

beforeEach(async () => {
  receivedIds = [];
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
