import uuid

from sqlalchemy import func, select

from app.models import Delivery, DeliveryAttempt
from tests.conftest import TestSession

NEW_ENDPOINT = {"url": "https://shopco.com/webhooks", "event_types": ["order.paid"]}
NEW_EVENT = {"type": "order.paid", "payload": {"order_id": 7}}


async def create_delivery(client, tenant_headers) -> str:
    await client.post("/endpoints", headers=tenant_headers, json=NEW_ENDPOINT)
    event_res = await client.post("/events", headers=tenant_headers, json=NEW_EVENT)
    event_id = uuid.UUID(event_res.json()["id"])

    async with TestSession() as db:
        delivery = await db.scalar(select(Delivery).where(Delivery.event_id == event_id))
        return str(delivery.id)


async def test_list_deliveries_and_filter_by_status(client, shopco):
    delivery_id = await create_delivery(client, shopco)

    async with TestSession() as db:
        delivery = await db.get(Delivery, uuid.UUID(delivery_id))
        delivery.status = "dead"
        delivery.attempts_count = 5
        await db.commit()

    all_res = await client.get("/deliveries", headers=shopco)
    assert all_res.status_code == 200
    assert len(all_res.json()) == 1

    dead_res = await client.get("/deliveries?status=dead", headers=shopco)
    assert dead_res.status_code == 200
    assert [row["id"] for row in dead_res.json()] == [delivery_id]

    pending_res = await client.get("/deliveries?status=pending", headers=shopco)
    assert pending_res.status_code == 200
    assert pending_res.json() == []


async def test_get_delivery_includes_attempt_history(client, shopco):
    delivery_id = await create_delivery(client, shopco)

    async with TestSession() as db:
        delivery_uuid = uuid.UUID(delivery_id)
        db.add(
            DeliveryAttempt(
                delivery_id=delivery_uuid,
                attempt_number=1,
                response_status=500,
                error="HTTP 500",
                duration_ms=120,
            )
        )
        db.add(
            DeliveryAttempt(
                delivery_id=delivery_uuid,
                attempt_number=2,
                response_status=200,
                error=None,
                duration_ms=45,
            )
        )
        await db.commit()

    res = await client.get(f"/deliveries/{delivery_id}", headers=shopco)
    assert res.status_code == 200
    body = res.json()
    assert body["id"] == delivery_id
    assert [a["attempt_number"] for a in body["attempts"]] == [1, 2]
    assert body["attempts"][0]["error"] == "HTTP 500"
    assert body["attempts"][1]["response_status"] == 200


async def test_replay_dead_delivery_resets_status_and_keeps_attempt_log(client, shopco):
    delivery_id = await create_delivery(client, shopco)

    # Cannot replay while already pending.
    conflict = await client.post(f"/deliveries/{delivery_id}/replay", headers=shopco)
    assert conflict.status_code == 409

    async with TestSession() as db:
        delivery_uuid = uuid.UUID(delivery_id)
        delivery = await db.get(Delivery, delivery_uuid)
        delivery.status = "dead"
        delivery.attempts_count = 5
        db.add(
            DeliveryAttempt(
                delivery_id=delivery_uuid,
                attempt_number=5,
                response_status=500,
                error="HTTP 500",
                duration_ms=80,
            )
        )
        await db.commit()

    res = await client.post(f"/deliveries/{delivery_id}/replay", headers=shopco)
    assert res.status_code == 202
    body = res.json()
    assert body["status"] == "pending"
    assert body["attempts_count"] == 0
    assert body["locked_until"] is None

    async with TestSession() as db:
        attempts_count = await db.scalar(select(func.count()).select_from(DeliveryAttempt))
        assert attempts_count == 1


async def test_tenant_cannot_view_or_replay_another_tenant_delivery(client, shopco, bookco):
    delivery_id = await create_delivery(client, shopco)

    assert (await client.get(f"/deliveries/{delivery_id}", headers=bookco)).status_code == 404
    assert (await client.post(f"/deliveries/{delivery_id}/replay", headers=bookco)).status_code == 404
    assert (await client.get("/deliveries", headers=bookco)).json() == []
