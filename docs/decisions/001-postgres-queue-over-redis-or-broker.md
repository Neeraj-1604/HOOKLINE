# ADR 001: Use PostgreSQL (`FOR UPDATE SKIP LOCKED`) as the Job Queue

- **Status:** Accepted

## Context
Hookline needs a durable job queue between the FastAPI ingest service (`api/`) and Node.js delivery workers (`worker/`), without losing webhooks on crashes.

## Decision
Store queued jobs directly in the `deliveries` table in PostgreSQL 16 and claim due rows using `FOR UPDATE OF d SKIP LOCKED` plus a `locked_until` lease. Do not introduce Redis, RabbitMQ, SQS, or Kafka yet.

## Consequences
- **Benefits:**
  - **Eliminates dual-write bugs:** `events` and `deliveries` are inserted inside one Postgres transaction — either both commit or neither exists.
  - **Simpler operations:** One datastore to run, migrate, back up, and debug.
  - **First-principles visibility:** Directly implements leases, visibility timeouts, backoff, dead-lettering, and row locking.
- **Trade-offs:**
  - Polling + frequent updates on `deliveries` generate write/vacuum load on the primary DB at very high scale.
  - Rate-limit counters in `rate_limit_buckets` require periodic pruning (or moving to Redis with key `TTL`).
- **When to revisit:** Move hot-path rate limiting to Redis and delivery queuing to SQS/RabbitMQ/Kafka if measured throughput (via `loadtest/ingest.js`) shows Postgres polling competing with API traffic.
