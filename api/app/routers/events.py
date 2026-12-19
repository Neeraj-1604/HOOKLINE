from fastapi import APIRouter, Depends, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_db
from app.dependencies import get_current_tenant
from app.models import Delivery, Endpoint, Event, Tenant
from app.schemas.event import EventCreate, EventOut

router = APIRouter(prefix="/events", tags=["events"])


@router.post("", response_model=EventOut, status_code=status.HTTP_202_ACCEPTED)
async def create_event(
    data: EventCreate,
    tenant: Tenant = Depends(get_current_tenant),
    db: AsyncSession = Depends(get_db),
):
    event = Event(tenant_id=tenant.id, type=data.type, payload=data.payload)
    db.add(event)
    await db.flush()

    result = await db.execute(
        select(Endpoint).where(
            Endpoint.tenant_id == tenant.id,
            Endpoint.active,
            Endpoint.event_types.any(data.type),
        )
    )
    for endpoint in result.scalars().all():
        db.add(Delivery(event_id=event.id, endpoint_id=endpoint.id))

    await db.commit()
    return event
