# ADR 002: Guarantee At-Least-Once Delivery (Not Exactly-Once)

- **Status:** Accepted

## Context
Webhook delivery crosses an unreliable HTTP network to external tenant servers. A receiver can process a request and commit its side effect right before a TCP drop, timeout, or worker crash prevents Hookline from seeing `200 OK`.

## Decision
Guarantee **at-least-once delivery** with bounded retries (5 attempts with exponential backoff + equal jitter) and a `'dead'` dead-letter state. Include a stable `X-Hookline-Event-Id` header on every attempt (and replay) so receivers can deduplicate safely.

## Consequences
- **Benefits:**
  - Honest, achievable guarantee under network partitions and sudden crashes (`SIGKILL`).
  - Zero silently lost events when acknowledgements disappear or workers crash.
- **Proof in automated tests:**
  - **Scenario (a)** (`worker/tests/worker.test.js`): 4 healthy workers concurrently claim and deliver 40 rows once each.
  - **Scenario (b)** (`worker/tests/worker.test.js`): lost TCP acknowledgement triggers a retry with the same `X-Hookline-Event-Id`; demo receiver records only 1 side effect.
  - **Chaos test** (`worker/tests/chaos.test.js`): hard `SIGKILL` mid-flight leaves rows leased; surviving worker recovers all 3 events with 1 effect per event.
- **Trade-offs:**
  - Receivers **must** be idempotent (deduplicating on `X-Hookline-Event-Id`).
  - Exact ordering of webhooks is not guaranteed across retries or parallel workers.
