# Hookline

Hookline is a multi-tenant webhook delivery platform built with **FastAPI**, **Node.js**, and **PostgreSQL 16**. Clients ingest events via an authenticated API, and separate stateless worker processes reliably deliver signed webhooks with retries, dead-lettering, circuit breaking, and replay.

> **Core guarantee:** **At-least-once delivery** with bounded retries and dead-lettering (not exactly-once). Every attempt carries a stable `X-Hookline-Event-Id` header so receivers can deduplicate safely.

## Architecture

```mermaid
flowchart LR
  Client["Client"] -->|"POST /events"| API["api/ (FastAPI)"]
  API -->|"rate limit + atomic outbox tx"| DB["PostgreSQL 16 (Data + Queue)"]
  Worker["worker/ (Node.js 22)"] -->|"SKIP LOCKED + 30s lease"| DB
  Worker -->|"HMAC-SHA256 signed POST"| Receiver["Tenant Endpoint"]
  Worker -->|"attempt log + backoff / breaker"| DB
```

See [docs/architecture.md](docs/architecture.md) for the sequence diagram, reliability walls, and full table schema.

## What's Implemented

- **Auth & Multi-Tenancy:** Bearer API keys (`hk_live_...`) stored only as salted HMAC-SHA256 hashes (`api_keys`); strict tenant isolation (`404` on cross-tenant access).
- **Event Ingest & Outbox:** `POST /events` (`202 Accepted`) supports `Idempotency-Key` (`INSERT ... ON CONFLICT DO NOTHING`, `422` on payload/type mismatch) and writes the `event` + matching `deliveries` in one Postgres transaction.
- **Concurrent Worker Queue:** Node.js workers claim due rows with `FOR UPDATE OF d SKIP LOCKED` inside a short transaction, stamp a `30s` `locked_until` lease, release the DB connection during HTTP calls, and guard updates against stale workers using exact `locked_until` timestamps.
- **Reliability:** Exponential backoff with equal jitter (`5s` base, `5m` cap), dead-letter after `5` attempts, `10s` HTTP timeout, `redirect: "manual"`, HMAC-SHA256 signing (`X-Hookline-Signature: v1=<hex>` over `${timestamp}.${rawBody}`), and graceful `SIGTERM`/`SIGINT` shutdown.
- **Protection & Recovery:** Postgres-backed per-endpoint circuit breaker (`closed` / `open` / `half_open`, trips after 5 consecutive failures for 60s, 1 probe at a time), atomic per-tenant fixed-window rate limiting (`60/min` default, `429` + `Retry-After`), delivery log endpoints, and manual replay.
- **Testing & CI:** `pytest` API suite, `node:test` worker suite (concurrent claims, stale fencing, backoff/jitter, dead-letter, HMAC, `SIGTERM`, lost-ack Scenario b), `SIGKILL` chaos recovery test, `k6` load test scripts, and GitHub Actions CI.

## API Endpoints

| Method | Path | Purpose |
| :--- | :--- | :--- |
| `GET` | `/health`, `/health/db` | Liveness & Postgres readiness checks |
| `GET` | `/me` | Verify API key and return tenant |
| `POST` / `GET` | `/endpoints` | Create (returns `whsec_...` once) / list endpoints |
| `GET` / `PATCH` / `DELETE` | `/endpoints/{id}` | Manage a single endpoint |
| `POST` | `/events` | Ingest event (`202`, rate-limited, supports `Idempotency-Key`) |
| `GET` | `/deliveries` | List deliveries (`?status=pending\|delivered\|dead`, `?endpoint_id=`) |
| `GET` | `/deliveries/{id}` | Delivery details + chronological `delivery_attempts` |
| `POST` | `/deliveries/{id}/replay` | Re-queue a `dead` or `delivered` delivery (`202`; `409` if `pending`) |

## Quick Start

1. Copy `.env.example` to `.env` and customize `POSTGRES_PASSWORD` and `API_KEY_SALT`.
2. Start the stack and run migrations:
   ```bash
   docker compose up -d --build
   docker compose exec api alembic upgrade head
   ```
3. Create a tenant and get an API key (shown once):
   ```bash
   docker compose exec api python -m app.scripts.create_tenant ShopCo
   ```
4. Scale workers horizontally if desired:
   ```bash
   docker compose up -d --scale worker=3
   ```

## Running Tests

Make sure the `hookline_test` database exists in Postgres, then run:

```bash
docker compose exec api alembic upgrade head
docker compose exec worker npm test
docker compose exec api pytest
```

GitHub Actions (`.github/workflows/ci.yml`) runs migrations on both `hookline` and `hookline_test`, executes `npm test` (including `chaos.test.js` sequentially via `--test-concurrency=1`), and runs `pytest` on every push to `main` and pull request.

## Load Test Results (`k6`)

Follow [loadtest/README.md](loadtest/README.md) to run both `rate_limit` and `throughput` modes via `grafana/k6`, then record your measured numbers here:

| Mode | Rate Limit | VUs | Throughput (req/s) | p95 Latency | 202 / 429 / Errors | Hardware |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `rate_limit` | `60/min` | `5` | _TBD_ | _TBD_ | _TBD_ | _TBD_ |
| `throughput` | `100000/min` | `0→25→0` | _TBD_ | _TBD_ | _TBD_ | _TBD_ |

## Key Design Trade-offs

- **Postgres queue vs. Redis/SQS/Kafka:** Single-transaction outbox eliminates dual-write lost messages and cuts moving parts; revisit if polling/vacuum load competes with API queries. See [ADR 001](docs/decisions/001-postgres-queue-over-redis-or-broker.md).
- **At-least-once vs. exactly-once:** Lost acknowledgements always trigger retries with the same `X-Hookline-Event-Id`; receivers must deduplicate. See [ADR 002](docs/decisions/002-at-least-once-delivery.md).
- **Fixed-window rate limiting:** Simple atomic Postgres upsert shared across API containers, but allows up to `2×` bursts across a minute boundary and stores old minute rows until pruned (Redis with `TTL` + sliding window is the natural next upgrade).
- **`attempts_count` incremented on `saveResult`:** Clean attempt numbering for HTTP failures, though a hard `SIGKILL`/OOM before saving does not consume an attempt (poison-pill crash loop trade-off).
- **Retrying all non-`2xx` responses:** Forgiving during brief tenant misconfigurations, though production systems often dead-letter permanent statuses like `410 Gone` immediately.
- **Replay preserves circuit breaker state:** Re-queuing a delivery does not force-close an `'open'` circuit breaker so a still-broken endpoint still probes safely first.

## Docs

- Architecture & diagrams: [docs/architecture.md](docs/architecture.md)
- Decisions (ADRs): [docs/decisions/](docs/decisions/)
- Learning log: [docs/learning-log.md](docs/learning-log.md)
- Load tests: [loadtest/README.md](loadtest/README.md)
