
from sqlalchemy import func, select

from app.models import Delivery, Event
from tests.conftest import TestSession

NEW_ENDPOINT = {"url": "https://shopco.com/webhooks", "event_types": ["order.paid"]}
NEW_EVENT = {"type": "order.paid", "payload": {"order_id": 42}}


async def test_same_event_five_times_creates_one_event(client, shopco):
    await client.post("/endpoints", headers=shopco, json=NEW_ENDPOINT)
    headers = {**shopco, "Idempotency-Key": "order-42-paid"}

    ids = set()
    for _ in range(5):
        response = await client.post("/events", headers=headers, json=NEW_EVENT)
        assert response.status_code == 202
        ids.add(response.json()["id"])

    assert len(ids) == 1
    async with TestSession() as db:
        assert await db.scalar(select(func.count()).select_from(Event)) == 1
        assert await db.scalar(select(func.count()).select_from(Delivery)) == 1
