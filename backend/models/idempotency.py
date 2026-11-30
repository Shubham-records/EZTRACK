from uuid import uuid4
from sqlalchemy import Column, DateTime, ForeignKey, Index, Integer, String, Text, UniqueConstraint, func
from sqlalchemy.dialects.postgresql import UUID

from core.database import Base


class IdempotencyKey(Base):
    """Stores idempotent mutation responses scoped by (gymId, key)."""

    __tablename__ = "IdempotencyKey"
    __table_args__ = (
        UniqueConstraint("gymId", "key", name="uq_idempotency_key_gym_key"),
        Index("ix_idempotency_key_created_at", "createdAt"),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    key = Column(String(100), nullable=False)
    gymId = Column(UUID(as_uuid=True), ForeignKey("Gym.id", ondelete="CASCADE"), nullable=False)
    userId = Column(UUID(as_uuid=True), ForeignKey("User.id", ondelete="CASCADE"), nullable=True)
    method = Column(String(16), nullable=False)
    path = Column(String(512), nullable=False)
    requestHash = Column(String(64), nullable=False)
    status = Column(String(32), nullable=False, server_default="in_progress", default="in_progress")
    statusCode = Column(Integer, nullable=True)
    responseBody = Column(Text, nullable=True)
    createdAt = Column(DateTime(timezone=True), nullable=False, server_default=func.now(), default=func.now())
