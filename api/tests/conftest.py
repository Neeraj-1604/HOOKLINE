import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from app.config import settings
from app.db import Base, get_db
from app.main import app
from app.models import ApiKey, Tenant
from app.services.api_keys import generate_api_key
test_url = make_url(settings.database_url).set(database="hookline_test")
test_engine = create_async_engine(test_url, poolclass=NullPool)
TestSession = async_sessionmaker(test_engine, expire_on_commit=False)


async def get_test_db():
    async with TestSession() as session:
        yield session

@pytest.fixture
async def client():
    async with test_engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)
        await conn.run_sync(Base.metadata.create_all)

    app.dependency_overrides[get_db] = get_test_db
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as c:
        yield c
    app.dependency_overrides.clear()


async def create_tenant(name: str) -> dict:
    raw_key, key_prefix, key_hash = generate_api_key()
    async with TestSession() as db:
        tenant = Tenant(name=name)
        db.add(tenant)
        await db.flush()
        db.add(ApiKey(tenant_id=tenant.id, name="test", key_prefix=key_prefix, key_hash=key_hash))
        await db.commit()
    return {"Authorization": f"Bearer {raw_key}"}


@pytest.fixture
async def shopco(client):
    return await create_tenant("ShopCo")

@pytest.fixture
async def bookco(client):
    return await create_tenant("BookCo")