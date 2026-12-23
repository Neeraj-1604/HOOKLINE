# Hookline Architecture

Hookline is a multi-tenant webhook delivery platform guaranteeing **at-least-once delivery** with bounded retries, dead-lettering, HMAC-SHA256 signing, per-endpoint circuit breaking, per-tenant rate limiting, and manual replay.

## System Overview

```mermaid
flowchart LR
  Client["Tenant Backend (Client)"]
  API["api/ (FastAPI, Python 3.12)"]
  DB["PostgreSQL 16 (Data + Job Queue)"]
  W1["worker-1 (Node.js 22)"]
  W2["worker-N (Node.js 22)"]
  Target["Tenant Webhook Receiver"]

  Client -->|"POST /events (Bearer key + Idempotency-Key)"| API
  API -->|"1. Atomic quota check (rate_limit_buckets)"| DB
  API -->|"2. Single tx: event + pending deliveries (202)"| DB
  W1 -->|"Claim (FOR UPDATE OF d SKIP LOCKED + 30s lease)"| DB
  W2 -->|"Claim (FOR UPDATE OF d SKIP LOCKED + 30s lease)"| DB
  W1 -->|"Signed HTTP POST (HMAC-SHA256 + 10s timeout)"| Target
  W2 -->|"Signed HTTP POST (HMAC-SHA256 + 10s timeout)"| Target
  W1 -->|"Save attempt + update status / breaker"| DB
  W2 -->|"Save attempt + update status / breaker"| DB
```

## Delivery & At-Least-Once Lifecycle

```mermaid
sequenceDiagram
  participant C as Client
  participant A as FastAPI API
  participant DB as PostgreSQL 16
  participant W as Node.js Worker
  participant R as Tenant Receiver

  C->>A: POST /events (Idempotency-Key)
  A->>DB: Upsert rate_limit_buckets (commit immediately)
  A->>DB: Tx: insert event + deliveries (status = pending)
  A-->>C: 202 Accepted

  W->>DB: Short tx 1: claim due rows, set locked_until = now() + 30s
  W->>R: HTTP POST (X-Hookline-Event-Id, Timestamp, Signature)
  Note over W,R: Network drops after receiver applies effect (lost ack)
  W->>DB: Short tx 2: log delivery_attempt, backoff with equal jitter, clear locked_until

  W->>DB: Short tx 1: reclaim after backoff
  W->>R: Retry HTTP POST (same X-Hookline-Event-Id)
  R-->>W: 200 OK (deduplicated by event ID)
  W->>DB: Short tx 2: log attempt, status = delivered, locked_until = NULL
```

## Three Reliability Walls

1. **Rate limiting (`POST /events`, per tenant):** Protects the API and database. Atomic fixed-window counter in `rate_limit_buckets` (`60/min` default), committed immediately so rejected downstream requests still count against quota. Returns `429` with `Retry-After`.
2. **Circuit breaker (per endpoint, shared in Postgres):** Protects workers and healthy tenants from outages. After 5 consecutive failures, `circuit_state` flips to `'open'` for 60s so workers skip remaining deliveries for that URL. Once cooldown (or an expired 30s probe lease) passes, one worker sends exactly one `'half_open'` probe before closing or re-opening.
3. **Exponential backoff with equal jitter (per delivery):** Protects recovering receivers from retry spikes. Failed deliveries double from `5s` up to `5m`, randomized in `[cap / 2, cap)`. After 5 failed attempts, rows move to `'dead'` for inspection and manual replay.

## Data Model (7 Tables)

| Table | Purpose |
| :--- | :--- |
| `tenants` | Isolated customer accounts owning API keys, endpoints, and events. |
| `api_keys` | Salted HMAC-SHA256 hashes of `hk_live_...` keys (raw keys never stored). |
| `endpoints` | Subscribed URLs, signing secrets (`whsec_...`), event filters, `active` flag, and circuit breaker state (`circuit_state`, `consecutive_failures`, `circuit_open_until`). |
| `events` | Ingested JSONB payloads with unique `(tenant_id, idempotency_key)`. |
| `deliveries` | Durable job queue (`status` in `pending`/`delivered`/`dead`, `attempts_count`, `next_attempt_at`, `locked_until`), indexed by partial index `deliveries_due_idx` (`WHERE status = 'pending'`). |
| `delivery_attempts` | Append-only audit log of every HTTP attempt (`attempt_number`, `response_status`, `error`, `duration_ms`). |
| `rate_limit_buckets` | Fixed 1-minute per-tenant request counters (`(tenant_id, window_start)` primary key). |

## Worker Transaction Design

Workers never hold a Postgres transaction open during outbound HTTP calls:
1. **Short transaction 1:** `WITH picked AS (... FOR UPDATE OF d SKIP LOCKED)` stamps a 30s `locked_until` lease and commits immediately.
2. **Outbound HTTP (`Promise.all`):** Signs `${timestamp}.${rawBody}` with HMAC-SHA256 (`v1=<hex>`), enforces a `10s` timeout, and uses `redirect: "manual"`. No DB connection is held.
3. **Short transaction 2:** Inserts into `delivery_attempts` and updates `deliveries` only when `status = 'pending' AND locked_until = <exact lease>::timestamptz` (preventing stale workers from overwriting reclaimed rows or tripping healthy circuit breakers).
