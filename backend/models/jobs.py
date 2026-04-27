import uuid
from sqlalchemy import Column, String, Integer, DateTime, JSON, Index, func
from sqlalchemy.dialects.postgresql import UUID
from core.database import Base


class BackgroundJob(Base):
    __tablename__ = "BackgroundJob"

    id          = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    gymId       = Column(String, nullable=False)
    jobType     = Column(String, nullable=False)
    status      = Column(String, nullable=False, default="pending")
    progress    = Column(Integer, nullable=False, default=0)
    total       = Column(Integer, nullable=False, default=0)
    result      = Column(JSON, nullable=True)
    error       = Column(String, nullable=True)
    createdAt   = Column(DateTime(timezone=True), nullable=False, default=func.now())
    updatedAt   = Column(DateTime(timezone=True), nullable=False, default=func.now(), onupdate=func.now())
    completedAt = Column(DateTime(timezone=True), nullable=True)

    __table_args__ = (
        Index("ix_backgroundjob_gymid", "gymId"),
    )
