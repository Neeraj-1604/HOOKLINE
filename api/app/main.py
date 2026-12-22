from fastapi import Depends, FastAPI
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_db
from app.dependencies import get_current_tenant
from app.models import Tenant
from app.routers import deliveries, endpoints, events

app = FastAPI(title="Hookline API")
app.include_router(endpoints.router)
app.include_router(events.router)
app.include_router(deliveries.router)


@app.get("/health")
def health():
    return {"status": "ok"}


@app.get("/health/db")
async def health_db(db: AsyncSession = Depends(get_db)):
    await db.execute(text("SELECT 1"))
    return {"database": "ok"}


@app.get("/me")
async def me(tenant: Tenant = Depends(get_current_tenant)):
    return {"id": tenant.id, "name": tenant.name}
