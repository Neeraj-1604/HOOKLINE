import secrets
import uuid

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_db
from app.dependencies import get_current_tenant
from app.models import Endpoint, Tenant
from app.schemas.endpoint import EndpointCreate, EndpointCreated, EndpointOut, EndpointUpdate

router = APIRouter(prefix="/endpoints", tags=["endpoints"])


@router.post("", response_model=EndpointCreated, status_code=status.HTTP_201_CREATED)
async def create_endpoint(
    data: EndpointCreate,
    tenant: Tenant = Depends(get_current_tenant),
    db: AsyncSession = Depends(get_db),
):
    endpoint = Endpoint(
        tenant_id=tenant.id,
        url=str(data.url),
        secret="whsec_" + secrets.token_urlsafe(32),
        event_types=data.event_types,
    )
    db.add(endpoint)
    await db.commit()
    return endpoint


@router.get("", response_model=list[EndpointOut])
async def list_endpoints(
    tenant: Tenant = Depends(get_current_tenant),
    db: AsyncSession = Depends(get_db),
):
    result = await db.execute(
        select(Endpoint)
        .where(Endpoint.tenant_id == tenant.id)
        .order_by(Endpoint.created_at.desc())
    )
    return result.scalars().all()


async def get_own_endpoint(
    endpoint_id: uuid.UUID,
    tenant: Tenant = Depends(get_current_tenant),
    db: AsyncSession = Depends(get_db),
) -> Endpoint:
    result = await db.execute(
        select(Endpoint).where(Endpoint.id == endpoint_id, Endpoint.tenant_id == tenant.id)
    )
    endpoint = result.scalar_one_or_none()
    if endpoint is None:
        raise HTTPException(status_code=404, detail="Endpoint not found")
    return endpoint


@router.get("/{endpoint_id}", response_model=EndpointOut)
async def get_endpoint(endpoint: Endpoint = Depends(get_own_endpoint)):
    return endpoint


@router.patch("/{endpoint_id}", response_model=EndpointOut)
async def update_endpoint(
    data: EndpointUpdate,
    endpoint: Endpoint = Depends(get_own_endpoint),
    db: AsyncSession = Depends(get_db),
):
    for field, value in data.model_dump(exclude_none=True, mode="json").items():
        setattr(endpoint, field, value)
    await db.commit()
    return endpoint


@router.delete("/{endpoint_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_endpoint(
    endpoint: Endpoint = Depends(get_own_endpoint),
    db: AsyncSession = Depends(get_db),
):
    await db.delete(endpoint)
    await db.commit()
