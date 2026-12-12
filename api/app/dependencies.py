from fastapi import Depends, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_db
from app.models import ApiKey, Tenant
from app.services.api_keys import hash_api_key

bearer=HTTPBearer(auto_error=False)
async def get_current_tenant(
    credentials: HTTPAuthorizationCredentials | None=Depends(bearer),
    db: AsyncSession=Depends(get_db),
)->Tenant: 
    unauthorized=HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Invalid or missing API Key",
        headers={"WWW-Authenticate": "Bearer"},
    )
    if credentials is None: 
        raise unauthorized

    key_hash=hash_api_key(credentials.credentials)
    result = await db.execute(
        select(Tenant)
        .join(ApiKey, ApiKey.tenant_id==Tenant.id)
        .where(ApiKey.key_hash==key_hash, ApiKey.revoked_at.is_(None))
    )
    tenant=result.scalar_one_or_none()

    if tenant is None: 
        raise unauthorized

    return tenant