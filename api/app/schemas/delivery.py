import uuid
from datetime import datetime

from pydantic import BaseModel, ConfigDict


class DeliveryAttemptOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    attempt_number: int
    response_status: int | None
    error: str | None
    duration_ms: int
    created_at: datetime


class DeliveryOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    event_id: uuid.UUID
    endpoint_id: uuid.UUID
    status: str
    attempts_count: int
    next_attempt_at: datetime
    locked_until: datetime | None
    created_at: datetime


class DeliveryDetailOut(DeliveryOut):
    attempts: list[DeliveryAttemptOut]
