# Hookline

Hookline is a webhook delivery platform built for learning backend reliability concepts.

## Current progress

- **Phase 0 (Done):** Docker Compose stack (`postgres:16-alpine` with named `postgres_data` volume and healthcheck, `api` FastAPI service, `worker` Node.js 22 service) plus `/health` and `/health/db`.
- **Phase 1 (Done):** Alembic schema migration for `tenants`, `api_keys`, `endpoints`, `events`, `deliveries` (with partial index on pending rows), and `delivery_attempts`; salted HMAC-SHA256 API-key auth; tenant-scoped endpoint CRUD; `pytest` suite.
- **Phase 2 (Done):** `POST /events` (`202 Accepted`) with `Idempotency-Key` handling (`ON CONFLICT DO NOTHING`, `422` on payload/type mismatch) and transactional outbox creation of event + delivery rows.
- **Phase 3 (Done):** Node.js worker claiming due deliveries with `FOR UPDATE OF d SKIP LOCKED`, sending HTTP `POST` webhooks with a 10s timeout, recording `delivery_attempts`, rescheduling failures (`+30s` temporary fixed delay), and `node:test` integration tests.

**Next:** Phase 4 — Reliability (exponential backoff with jitter, max attempts / dead-letter, HMAC webhook signing, `locked_until` lease + crash recovery, and graceful shutdown).

## Docs

- Learning log: `docs/learning-log.md`