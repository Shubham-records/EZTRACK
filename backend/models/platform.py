from uuid import uuid4

from sqlalchemy import BigInteger, Boolean, Column, DateTime, Integer, String, Text, func
from sqlalchemy.dialects.postgresql import ARRAY, JSONB, UUID

from core.database import Base


class SuperAdmin(Base):
    """Platform superadmin account stored in PostgreSQL."""

    __tablename__ = "SuperAdmin"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    username = Column(String, unique=True, nullable=False)
    password = Column(String, nullable=False)  # bcrypt hash
    createdAt = Column(DateTime(timezone=True), default=func.now(), server_default=func.now(), nullable=False)
    updatedAt = Column(DateTime(timezone=True), default=func.now(), server_default=func.now(), onupdate=func.now(), nullable=False)
    lastLoginAt = Column(DateTime(timezone=True), nullable=True)


class PlanTier(Base):
    """SaaS subscription plan tier catalog managed by platform superadmin."""

    __tablename__ = "PlanTier"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    code = Column(String, unique=True, nullable=False)
    name = Column(String, nullable=False)
    description = Column(Text, nullable=True)
    priceMonthlyPaise = Column(BigInteger, nullable=False, default=0, server_default="0")
    priceYearlyPaise = Column(BigInteger, nullable=True)
    whatsappCreditsMonthly = Column(Integer, nullable=False, default=0, server_default="0")
    maxMembers = Column(Integer, nullable=True)   # null or 0 = unlimited
    maxStaff = Column(Integer, nullable=True)     # null or 0 = unlimited
    maxBranches = Column(Integer, nullable=True)  # null or 0 = unlimited
    features = Column(ARRAY(String), nullable=True)
    isPublic = Column(Boolean, default=True, server_default="true", nullable=False)
    isActive = Column(Boolean, default=True, server_default="true", nullable=False)
    sortOrder = Column(Integer, default=0, server_default="0", nullable=False)
    isHighlighted = Column(Boolean, default=False, server_default="false", nullable=False)
    createdAt = Column(DateTime(timezone=True), default=func.now(), server_default=func.now(), nullable=False)
    updatedAt = Column(DateTime(timezone=True), default=func.now(), server_default=func.now(), onupdate=func.now(), nullable=False)


class PlatformSetting(Base):
    """Key-value JSONB table for global platform configuration."""

    __tablename__ = "PlatformSetting"

    key = Column(String, primary_key=True)
    value = Column(JSONB, nullable=False)
    updatedAt = Column(DateTime(timezone=True), default=func.now(), server_default=func.now(), onupdate=func.now(), nullable=False)
