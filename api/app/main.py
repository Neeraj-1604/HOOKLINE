from fastapi import Depends, FastAPI
from sqlalchemy import text
from app.db import get_db
from sqlalchemy.ext.asyncio import AsyncSession

app = FastAPI(title="Hookline API")


@app.get("/health")
def health():
    return {"status": "ok"}

@app.get("/health/db")
async def health_db(db: AsyncSession=Depends(get_db)):
    await db.execute(text("SELECT 1"))
    return {"database": "ok"}