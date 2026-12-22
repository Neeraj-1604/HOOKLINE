# Hookline

Hookline is a webhook delivery platform built for learning backend reliability concepts.

## Current progress

- **Phase 0 (Done):** Docker Compose stack (`postgres:16-alpine` with named `postgres_data` volume and healthcheck, `api` FastAPI service, `worker` Node.js 22 service) plus `/health` and `/health/db`.
- **Phase 1 (Done):** Alembic schema migration for `tenants`, `api_keys`, `endpoints`, `events`, `deliveries` (with partial index on pending rows), and `delivery_attempts`; salted HMAC-SHA256 API-key auth; tenant-scoped endpoint CRUD; `pytest` suite.
- **Phase 2 (Done):** `POST /events` (`202 Accepted`) with `Idempotency-Key` handling (`ON CONFLICT DO NOTHING`, `422` on payload/type mismatch) and transactional outbox creation of event + delivery rows.
- **Phase 3 (Done):** Node.js worker claiming due deliveries with `FOR UPDATE OF d SKIP LOCKED`, sending HTTP `POST` webhooks with a 10s timeout, recording `delivery_attempts`, and `node:test` integration tests.
- **Phase 4 (Done):** Reliability features — `locked_until` lease + crash recovery + stale-worker fencing (Alembic migration `a4f9c2e1b701`), exponential backoff with equal jitter (`backoff.js`), dead-letter after 5 attempts, HMAC-SHA256 signing (`sign.js` with `X-Hookline-Signature`), graceful `SIGTERM`/`SIGINT` shutdown (`index.js`), and Scenario (b) lost-acknowledgement idempotent receiver test.
- **Phase 5 (Done):** Protection & recovery — Postgres-backed per-endpoint circuit breaker (`closed`/`open`/`half_open`, migration `b8d4f0a2c913`), atomic per-tenant rate limiting on `POST /events` (`429` + `Retry-After`, migration `c3e7a19d4b52`), and tenant-scoped delivery log + replay endpoints (`GET /deliveries`, `GET /deliveries/{id}`, `POST /deliveries/{id}/replay`).

**Next:** Phase 6 — `k6` load test, chaos test, architecture diagram, GitHub Actions CI, and README with benchmark results & trade-offs.

## Docs

- Learning log: `docs/learning-log.md`