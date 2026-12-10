import uuid
from datetime import datetime
from sqlalchemy import ARRAY, DateTime, Text, func, ForeignKey, true,text
from sqlalchemy.orm import Mapped, mapped_column
from app.db import Base
class endpoint(Base):
    __tablename__="endpoint"
    id: Mapped[uuid.UUID]=mapped_column(primary_key=True, server_default=func.gen_random_uuid())
    tenant_id: Mapped[uuid.UUID]=mapped_column(ForeignKey("tenant.id", ondelete="CASCADE"), index=True)
    url: Mapped[str]=mapped_column(Text)
    secret: Mapped[str]=mapped_column(Text)
    event_types: Mapped[list[str]]=mapped_column(ARRAY(Text))
    active: Mapped[bool]=mapped_column(server_default=text("true"))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())

