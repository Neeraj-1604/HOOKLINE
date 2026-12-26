from fastapi import APIRouter, Depends, Header, HTTPException, status
from sqlalchemy import and_, literal, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_db
from app.dependencies import get_current_tenant
from app.models import Delivery, Endpoint, Event, Tenant
from app.schemas.event import EventCreate, EventOut
from app.services.rate_limit import enforce_event_rate_limit

router = APIRouter(prefix="/events", tags=["events"])


@router.post(
    "",
    response_model=EventOut,
    status_code=status.HTTP_202_ACCEPTED,
    dependencies=[Depends(enforce_event_rate_limit)],
)
async def create_event(
    data: EventCreate,
    idempotency_key: str | None = Header(default=None, min_length=1, max_length=255),
    tenant: Tenant = Depends(get_current_tenant),
    db: AsyncSession = Depends(get_db),
):
    result = await db.execute(
        insert(Event)
        .values(
            tenant_id=tenant.id,
            type=data.type,
            payload=data.payload,
            idempotency_key=idempotency_key,
        )
        .on_conflict_do_nothing(index_elements=["tenant_id", "idempotency_key"])
        .returning(Event)
    )
    event = result.scalar_one_or_none()

    if event is None:
        result = await db.execute(
            select(
                Event,
                and_(Event.type == data.type, Event.payload == data.payload),
            ).where(
                Event.tenant_id == tenant.id,
                Event.idempotency_key == idempotency_key,
            )
        )
        original, matches_request = result.one()
        if not matches_request:
            raise HTTPException(status_code=422, detail="Idempotency-Key was already used for a different event")
        return original

    await db.execute(
        insert(Delivery).from_select(
            [Delivery.event_id, Delivery.endpoint_id],
            select(literal(event.id), Endpoint.id).where(
                Endpoint.tenant_id == tenant.id,
                Endpoint.active,
                Endpoint.event_types.any(data.type),
            ),
        )
    )

    await db.commit()
    return event
