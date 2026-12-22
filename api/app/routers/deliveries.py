import uuid
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_db
from app.dependencies import get_current_tenant
from app.models import Delivery, DeliveryAttempt, Event, Tenant
from app.schemas.delivery import DeliveryDetailOut, DeliveryOut

router = APIRouter(prefix="/deliveries", tags=["deliveries"])


@router.get("", response_model=list[DeliveryOut])
async def list_deliveries(
    delivery_status: Literal["pending", "delivered", "dead"] | None = Query(default=None, alias="status"),
    endpoint_id: uuid.UUID | None = None,
    limit: int = Query(default=50, ge=1, le=100),
    tenant: Tenant = Depends(get_current_tenant),
    db: AsyncSession = Depends(get_db),
):
    stmt = (
        select(Delivery)
        .join(Event, Event.id == Delivery.event_id)
        .where(Event.tenant_id == tenant.id)
        .order_by(Delivery.created_at.desc())
        .limit(limit)
    )
    if delivery_status is not None:
        stmt = stmt.where(Delivery.status == delivery_status)
    if endpoint_id is not None:
        stmt = stmt.where(Delivery.endpoint_id == endpoint_id)

    result = await db.execute(stmt)
    return result.scalars().all()


@router.get("/{delivery_id}", response_model=DeliveryDetailOut)
async def get_delivery(
    delivery_id: uuid.UUID,
    tenant: Tenant = Depends(get_current_tenant),
    db: AsyncSession = Depends(get_db),
):
    result = await db.execute(
        select(Delivery)
        .join(Event, Event.id == Delivery.event_id)
        .where(Delivery.id == delivery_id, Event.tenant_id == tenant.id)
    )
    delivery = result.scalar_one_or_none()
    if delivery is None:
        raise HTTPException(status_code=404, detail="Delivery not found")

    attempts_result = await db.execute(
        select(DeliveryAttempt)
        .where(DeliveryAttempt.delivery_id == delivery.id)
        .order_by(DeliveryAttempt.created_at.asc(), DeliveryAttempt.attempt_number.asc())
    )
    attempts = attempts_result.scalars().all()
    return DeliveryDetailOut(**DeliveryOut.model_validate(delivery).model_dump(), attempts=attempts)


@router.post("/{delivery_id}/replay", response_model=DeliveryOut, status_code=status.HTTP_202_ACCEPTED)
async def replay_delivery(
    delivery_id: uuid.UUID,
    tenant: Tenant = Depends(get_current_tenant),
    db: AsyncSession = Depends(get_db),
):
    result = await db.execute(
        select(Delivery)
        .join(Event, Event.id == Delivery.event_id)
        .where(Delivery.id == delivery_id, Event.tenant_id == tenant.id)
        .with_for_update(of=Delivery)
    )
    delivery = result.scalar_one_or_none()
    if delivery is None:
        raise HTTPException(status_code=404, detail="Delivery not found")

    if delivery.status == "pending":
        raise HTTPException(status_code=409, detail="Delivery is already pending")

    delivery.status = "pending"
    delivery.attempts_count = 0
    delivery.next_attempt_at = func.now()
    delivery.locked_until = None
    await db.commit()
    await db.refresh(delivery)
    return delivery
