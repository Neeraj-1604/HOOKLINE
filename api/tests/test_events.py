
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


async def test_idempotency_key_distinguishes_json_booleans_from_numbers(client, shopco):
    headers = {**shopco, "Idempotency-Key": "order-42-paid"}
    original = {**NEW_EVENT, "payload": {"order_id": 42, "paid": True}}
    reordered = {**NEW_EVENT, "payload": {"paid": True, "order_id": 42}}
    changed = {**NEW_EVENT, "payload": {"order_id": 42, "paid": 1}}

    first = await client.post("/events", headers=headers, json=original)
    assert first.status_code == 202
    replay = await client.post("/events", headers=headers, json=reordered)
    assert replay.status_code == 202
    assert replay.json()["id"] == first.json()["id"]
    conflict = await client.post("/events", headers=headers, json=changed)
    assert conflict.status_code == 422


async def test_event_creates_deliveries_only_for_matching_active_tenant_endpoints(client, shopco, bookco):
    expected_ids = set()
    for _ in range(2):
        endpoint = await client.post("/endpoints", headers=shopco, json=NEW_ENDPOINT)
        assert endpoint.status_code == 201
        expected_ids.add(endpoint.json()["id"])

    inactive = await client.post("/endpoints", headers=shopco, json=NEW_ENDPOINT)
    assert inactive.status_code == 201
    inactive_id = inactive.json()["id"]
    disabled = await client.patch(f"/endpoints/{inactive_id}", headers=shopco, json={"active": False})
    assert disabled.status_code == 200

    unsubscribed = await client.post(
        "/endpoints", headers=shopco, json={**NEW_ENDPOINT, "event_types": ["order.refunded"]}
    )
    assert unsubscribed.status_code == 201
    other_tenant = await client.post("/endpoints", headers=bookco, json=NEW_ENDPOINT)
    assert other_tenant.status_code == 201

    event = await client.post("/events", headers=shopco, json=NEW_EVENT)
    assert event.status_code == 202
    async with TestSession() as db:
        deliveries = (await db.scalars(select(Delivery))).all()

    assert {str(delivery.endpoint_id) for delivery in deliveries} == expected_ids
    assert len(deliveries) == len(expected_ids)
    assert all(str(delivery.event_id) == event.json()["id"] for delivery in deliveries)
