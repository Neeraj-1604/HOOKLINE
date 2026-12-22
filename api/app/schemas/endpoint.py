import uuid
from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field, HttpUrl


class EndpointCreate(BaseModel):
    url: HttpUrl
    event_types: list[str] = Field(min_length=1)


class EndpointUpdate(BaseModel):
    url: HttpUrl | None = None
    event_types: list[str] | None = Field(default=None, min_length=1)
    active: bool | None = None


class EndpointOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    url: str
    event_types: list[str]
    active: bool
    circuit_state: str
    created_at: datetime


class EndpointCreated(EndpointOut):
    secret: str
