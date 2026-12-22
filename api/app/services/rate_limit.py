from fastapi import Depends, HTTPException, Response, status
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.db import get_db
from app.dependencies import get_current_tenant
from app.models import Tenant

CONSUME_SLOT_SQL = text(
    """
    INSERT INTO rate_limit_buckets (tenant_id, window_start, request_count)
    VALUES (:tenant_id, date_trunc('minute', now()), 1)
    ON CONFLICT (tenant_id, window_start)
    DO UPDATE SET request_count = rate_limit_buckets.request_count + 1
    WHERE rate_limit_buckets.request_count < :limit
    RETURNING request_count
    """
)

RETRY_AFTER_SQL = text(
    """
    SELECT GREATEST(
      1,
      CEIL(EXTRACT(EPOCH FROM (date_trunc('minute', now()) + interval '1 minute' - now())))
    )::int
    """
)


async def enforce_event_rate_limit(
    response: Response,
    tenant: Tenant = Depends(get_current_tenant),
    db: AsyncSession = Depends(get_db),
) -> None:
    limit = settings.events_rate_limit_per_minute
    result = await db.execute(
        CONSUME_SLOT_SQL,
        {"tenant_id": tenant.id, "limit": limit},
    )
    count = result.scalar_one_or_none()
    # Commit immediately so rejected/failed downstream requests still count against quota.
    await db.commit()

    if count is None:
        retry_after = (await db.execute(RETRY_AFTER_SQL)).scalar_one()
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Rate limit exceeded",
            headers={
                "Retry-After": str(retry_after),
                "X-RateLimit-Limit": str(limit),
                "X-RateLimit-Remaining": "0",
            },
        )

    response.headers["X-RateLimit-Limit"] = str(limit)
    response.headers["X-RateLimit-Remaining"] = str(max(0, limit - count))
