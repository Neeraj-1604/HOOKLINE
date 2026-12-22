# Hookline Load Tests (`k6`)

Runs against your local Docker Compose stack using the `grafana/k6` container (no local `k6` install required).

## 1. Create a test tenant and grab its API key

```bash
docker compose exec api python -m app.scripts.create_tenant LoadTestCo
```

Copy the printed `hk_live_...` key. Optionally register an endpoint subscribed to `order.paid` so `POST /events` also exercises outbox delivery fan-out:

```bash
curl -X POST http://localhost:8000/endpoints \
  -H "Authorization: Bearer <API_KEY>" \
  -H "Content-Type: application/json" \
  -d '{"url": "https://example.com/webhook", "event_types": ["order.paid"]}'
```

## 2. Mode A — Verify rate limiting (`60/min` default)

Sends 100 requests across 5 virtual users and asserts that `429` kicks in with **0** unexpected (`5xx`/timeout) errors:

```bash
docker run --rm --network host \
  -v "$(pwd)/loadtest:/scripts:ro" \
  -e MODE=rate_limit \
  -e API_KEY="<API_KEY>" \
  grafana/k6 run /scripts/ingest.js
```

## 3. Mode B — Measure ingest throughput & latency

Temporarily raise `EVENTS_RATE_LIMIT_PER_MINUTE=100000` in `.env` and recreate the `api` container so the limiter doesn't cap the benchmark:

```bash
docker compose up -d api
docker run --rm --network host \
  -v "$(pwd)/loadtest:/scripts:ro" \
  -e MODE=throughput \
  -e API_KEY="<API_KEY>" \
  grafana/k6 run /scripts/ingest.js
```

*(You can pass multiple tenants with `-e API_KEYS="key1,key2,key3"` to spread writes across tenants.)*

When done, restore `EVENTS_RATE_LIMIT_PER_MINUTE=60` in `.env` and run `docker compose up -d api`.

## 4. What numbers to record in `README.md`

- `http_reqs` (requests/sec)
- `http_req_duration` (`med` / `p(90)` / `p(95)`)
- `accepted_202`, `rate_limited_429`, `unexpected_errors`
- Hardware & setup used (CPU cores, Docker limits, number of endpoints per tenant)
