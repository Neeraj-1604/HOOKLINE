# Hookline Learning Log

Short notes after each phase covering what was built, the core concept, and key takeaways.

---

## Phase 0 — Setup (Docker, Compose, Postgres, Health Checks)
- **What we built:** `docker-compose.yml` orchestrating `postgres:16-alpine` (with a named `postgres_data` volume and `pg_isready` healthcheck), `api` (FastAPI on Python 3.12), and `worker` (Node.js 22), plus `/health` and `/health/db` (`SELECT 1`).
- **Core concepts:** Containers vs. local installs, Compose internal DNS (services reach Postgres via hostname `postgres`, not `localhost`), `depends_on` with `condition: service_healthy`, and keeping secrets in `.env` (ignored by Git) with placeholders in `.env.example`.

## Phase 1 — Schema, Migrations, Endpoint CRUD, API-Key Auth
- **What we built:** SQLAlchemy models and Alembic migration (`1c92f276f931_create_initial_tables.py`) for `tenants`, `api_keys`, `endpoints`, `events`, `deliveries` (with partial index `deliveries_due_idx` on `status = 'pending'`), and `delivery_attempts`. Added salted HMAC-SHA256 API-key hashing (`hk_live_...`), Bearer auth (`get_current_tenant`), `create_tenant.py` script, tenant-scoped endpoint CRUD (`secret` returned only on creation), and `pytest` tests.
- **Core concepts:** Never storing raw API keys in the DB, tenant isolation (returning `404` for another tenant's endpoint ID), version-controlled schema changes with Alembic, and partial indexes to keep queue lookups fast.

## Phase 2 — Event Ingest, Idempotency Keys, Outbox Pattern
- **What we built:** `POST /events` (`202 Accepted`) using Postgres `INSERT ... ON CONFLICT (tenant_id, idempotency_key) DO NOTHING RETURNING *`, returning `422` if a reused key carries a different `type` or `payload`, and creating one pending `deliveries` row per active subscribed endpoint in the same transaction.
- **Core concepts:** Why event ingest returns `202` instead of calling customer URLs directly, how idempotency keys prevent duplicate events when clients retry, and why saving the event + delivery jobs in one DB transaction (outbox idea) avoids losing work on crashes.

## Phase 3 — Delivery Worker (`FOR UPDATE SKIP LOCKED`)
- **What we built:** Separate Node.js worker in `worker/src/`:
  - `db.js`: reusable Postgres connection pool with disconnect logging.
  - `claim.js`: selects due pending deliveries joining `events` and active `endpoints`, using `FOR UPDATE OF d SKIP LOCKED`.
  - `deliver.js`: sends HTTP `POST` with a 10s timeout and `redirect: "manual"`, cancels the response body to free sockets, logs every try into `delivery_attempts`, marks successes `'delivered'`, and reschedules failures `+30 seconds` (placeholder until Phase 4).
  - `batch.js`: wraps claim → parallel HTTP sends → result updates inside a transaction (`BEGIN`/`COMMIT`, closing the client to roll back on errors).
  - `index.js`: continuous polling loop that skips sleeping after a full batch.
  - `tests/worker.test.js`: integration tests for disjoint claims, 4 concurrent workers delivering 40 webhooks once each, and retry scheduling on HTTP `500`.
- **Key Q&A takeaways:**
  1. **`OF d` in `FOR UPDATE OF d SKIP LOCKED`:** Locks only the `deliveries` row (`d`), not the joined `events` or `endpoints` rows, so multiple workers can deliver different events to the same endpoint at the same time without blocking each other.
  2. **DB drop right before `COMMIT`:** Postgres rolls back the transaction, so all 5 rows stay `'pending'` with `next_attempt_at` unchanged. On the next poll, a worker sends them again even though the customer already got `200 OK` — this is why the system guarantees **at-least-once** delivery and why receivers should be idempotent.
  3. **`if (handled < batchSize)` before sleeping:** A full batch means there are probably more queued rows waiting, so the worker grabs the next batch immediately instead of idling for 2 seconds.
- **Known limitation carried into Phase 4:** `batch.js` currently holds the Postgres transaction and row locks open while awaiting outbound HTTP calls, uses a fixed 30s retry delay with no max attempts/dead-letter, does not fetch `ep.secret` or sign webhooks with HMAC yet, and has no graceful shutdown.

*Personal notes to add:*
- What felt confusing at first?
- Anything I want to double-check in an interview?
