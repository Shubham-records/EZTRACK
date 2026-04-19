import uuid
from uuid import uuid4
from sqlalchemy import func
from sqlalchemy import (

    Column, Integer, String, Float, Boolean, Date, ForeignKey,
    Text, JSON, Index, DateTime, Numeric, CheckConstraint, text
)
from sqlalchemy.orm import relationship, validates
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.ext.hybrid import hybrid_property
from datetime import date
from core.database import Base

MONEY = Numeric(12, 2)

class ExternalContact(Base):
    __tablename__ = "ExternalContact"
    __table_args__ = (
        Index("ix_contact_gym_id",   "gymId"),
        Index("ix_contact_gym_type", "gymId", "isActive"),
    )

    id    = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    gymId = Column(UUID(as_uuid=True), ForeignKey("Gym.id"), nullable=False)

    name        = Column(String, nullable=False)
    phone       = Column(String, nullable=True)
    email       = Column(String, nullable=True)
    contactType = Column(String, nullable=True)   # vendor | service | consultant | partner | other
    company     = Column(String, nullable=True)
    address     = Column(Text, nullable=True)
    notes       = Column(Text, nullable=True)
    isActive    = Column(Boolean, default=True)

    # Object storage — contact photo URL (optional)
    # FIX: replaced LargeBinary imageData with a URL column
    imageUrl      = Column(String, nullable=True)

    # 1.7 Fix: Soft-delete for ExternalContact
    isDeleted = Column(Boolean, default=False, index=True)
    deletedAt = Column(DateTime(timezone=True), nullable=True)

    createdAt = Column(DateTime(timezone=True), default=func.now())
    updatedAt = Column(DateTime(timezone=True), default=func.now(), onupdate=func.now())

    gym = relationship("Gym", backref="externalContacts")


# ─────────────────────────────────────────────────────────────────────────────
# MemberPricing  (P2-2: Extracted from PricingConfig)
# ─────────────────────────────────────────────────────────────────────────────



