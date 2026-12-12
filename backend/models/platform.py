from uuid import uuid4

from sqlalchemy import BigInteger, Boolean, Column, DateTime, ForeignKey, Integer, String, Text, func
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


class Coupon(Base):
    """Superadmin-managed discount coupon redeemable by gym owners at plan checkout."""

    __tablename__ = "Coupon"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    code = Column(String, unique=True, nullable=False)  # stored uppercase
    description = Column(Text, nullable=True)
    discountType = Column(String, nullable=False)  # percent | flat
    discountValue = Column(BigInteger, nullable=False)  # percent 1-100, or paise
    planTierIds = Column(JSONB, nullable=True)  # list of PlanTier ids, null = all plans
    maxRedemptions = Column(Integer, nullable=True)  # null = unlimited
    perGymLimit = Column(Integer, nullable=True, default=1, server_default="1")  # null = unlimited
    redeemedCount = Column(Integer, nullable=False, default=0, server_default="0")
    validFrom = Column(DateTime(timezone=True), default=func.now(), server_default=func.now(), nullable=False)
    validUntil = Column(DateTime(timezone=True), nullable=True)
    durationMonths = Column(Integer, nullable=False, default=1, server_default="1")
    active = Column(Boolean, nullable=False, default=True, server_default="true")
    createdAt = Column(DateTime(timezone=True), default=func.now(), server_default=func.now(), nullable=False)


class CouponRedemption(Base):
    __tablename__ = "CouponRedemption"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    couponId = Column(UUID(as_uuid=True), ForeignKey("Coupon.id", ondelete="RESTRICT"), nullable=False, index=True)
    gymId = Column(UUID(as_uuid=True), ForeignKey("Gym.id", ondelete="CASCADE"), nullable=False, index=True)
    planTierId = Column(UUID(as_uuid=True), ForeignKey("PlanTier.id", ondelete="SET NULL"), nullable=True)
    amountBefore = Column(BigInteger, nullable=False)
    discount = Column(BigInteger, nullable=False)
    amountAfter = Column(BigInteger, nullable=False)
    createdAt = Column(DateTime(timezone=True), default=func.now(), server_default=func.now(), nullable=False)


class PlanPayment(Base):
    """Plan purchase order. provider: coupon | razorpay | manual_upi."""

    __tablename__ = "PlanPayment"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    gymId = Column(UUID(as_uuid=True), ForeignKey("Gym.id", ondelete="CASCADE"), nullable=False, index=True)
    planTierId = Column(UUID(as_uuid=True), ForeignKey("PlanTier.id", ondelete="SET NULL"), nullable=True)
    months = Column(Integer, nullable=False, default=1, server_default="1")
    amount = Column(BigInteger, nullable=False)
    discount = Column(BigInteger, nullable=False, default=0, server_default="0")
    finalAmount = Column(BigInteger, nullable=False)
    couponId = Column(UUID(as_uuid=True), ForeignKey("Coupon.id", ondelete="SET NULL"), nullable=True)
    provider = Column(String, nullable=False)
    status = Column(String, nullable=False, default="created", server_default="created")  # created | paid | failed
    providerRef = Column(String, nullable=True)
    createdAt = Column(DateTime(timezone=True), default=func.now(), server_default=func.now(), nullable=False)
    paidAt = Column(DateTime(timezone=True), nullable=True)
