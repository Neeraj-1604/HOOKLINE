from sqlalchemy import func, select

from app.config import settings
from app.models import Event
from tests.conftest import TestSession

NEW_EVENT = {"type": "order.paid", "payload": {"order_id": 1}}


async def test_rate_limit_blocks_over_quota_with_429(client, monkeypatch, shopco):
    monkeypatch.setattr(settings, "events_rate_limit_per_minute", 3)

    remaining = []
    for i in range(3):
        res = await client.post("/events", headers=shopco, json={**NEW_EVENT, "payload": {"order_id": i}})
        assert res.status_code == 202
        assert res.headers["x-ratelimit-limit"] == "3"
        remaining.append(res.headers["x-ratelimit-remaining"])
    assert remaining == ["2", "1", "0"]

    blocked = await client.post("/events", headers=shopco, json=NEW_EVENT)
    assert blocked.status_code == 429
    assert blocked.headers["x-ratelimit-limit"] == "3"
    assert blocked.headers["x-ratelimit-remaining"] == "0"
    retry_after = int(blocked.headers["retry-after"])
    assert 1 <= retry_after <= 60

    async with TestSession() as db:
        assert await db.scalar(select(func.count()).select_from(Event)) == 3


async def test_rate_limit_is_isolated_per_tenant(client, monkeypatch, shopco, bookco):
    monkeypatch.setattr(settings, "events_rate_limit_per_minute", 1)

    assert (await client.post("/events", headers=shopco, json=NEW_EVENT)).status_code == 202
    assert (await client.post("/events", headers=shopco, json=NEW_EVENT)).status_code == 429

    # BookCo still has its own independent quota.
    assert (await client.post("/events", headers=bookco, json=NEW_EVENT)).status_code == 202


async def test_failed_idempotency_conflict_still_consumes_quota(client, monkeypatch, shopco):
    monkeypatch.setattr(settings, "events_rate_limit_per_minute", 2)
    headers = {**shopco, "Idempotency-Key": "same-key"}

    assert (await client.post("/events", headers=headers, json={"type": "a", "payload": {}})).status_code == 202
    assert (await client.post("/events", headers=headers, json={"type": "b", "payload": {}})).status_code == 422
    assert (await client.post("/events", headers=shopco, json=NEW_EVENT)).status_code == 429
