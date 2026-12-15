import uuid 
from datetime import datetime
from pydantic import BaseModel, ConfigDict, Field

class EventCreate(BaseModel):
    type: str = Field(min_length=1)
    payload: dict


class EventOut(BaseModel):
    model_config=ConfigDict(from_attributes=False)
    id: uuid.UUID
    type: str
    created_at: datetime

