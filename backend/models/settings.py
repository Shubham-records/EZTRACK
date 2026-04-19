import uuid
from uuid import uuid4
from sqlalchemy import func
from sqlalchemy.dialects.postgresql import ARRAY, UUID
from sqlalchemy import (

    Column, Integer, String, Float, Boolean, Date, ForeignKey,
    Text, JSON, Index, DateTime, Numeric, CheckConstraint, text
)
from sqlalchemy.orm import relationship, validates
from sqlalchemy.ext.hybrid import hybrid_property
from datetime import date
from core.database import Base

MONEY = Numeric(12, 2)

class GymSettings(Base):
    __tablename__ = "GymSettings"

    id    = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    gymId = Column(UUID(as_uuid=True), ForeignKey("Gym.id"), nullable=False, unique=True)

    # General
    currency           = Column(String, default="INR")
    dateFormat         = Column(String, default="DD/MM/YYYY")
    timezone           = Column(String, default="Asia/Kolkata")
    financialYearStart = Column(String, default="April")

    # GST
    enableGST        = Column(Boolean, default=False)
    memberGSTPercent = Column(Numeric(5, 2), default=18.0)    # percentage, not currency
    proteinGSTPercent = Column(Numeric(5, 2), default=18.0)
    gstin            = Column(String, nullable=True)
    showGSTBreakup   = Column(Boolean, default=True)
    hsnService       = Column(String, default="99979")
    hsnGoods         = Column(String, default="21069099")

    # Billing
    invoicePrefix      = Column(String, default="EZT-")
    receiptPrefix      = Column(String, default="RCP-")
    invoiceStartNumber = Column(Integer, default=1)
    showLogoOnInvoice  = Column(Boolean, default=True)
    showTermsOnInvoice = Column(Boolean, default=True)
    invoiceTermsText   = Column(Text, nullable=True)

    # Stock
    lowStockThreshold   = Column(Integer, default=5)
    reorderPoint        = Column(Integer, default=10)
    expiryWarningDays   = Column(Integer, default=30)
    expiryRange         = Column(Integer, default=30)
    postExpiryGraceDays = Column(Integer, default=30)
    admissionExpiryDays = Column(Integer, default=365)
    readmissionDiscount = Column(Integer, default=50)
    admissionFee        = Column(MONEY, default=0.0)   # ARCH-03
    reAdmissionFee      = Column(MONEY, default=0.0)

    # Personal Training
    enablePersonalTraining = Column(Boolean, default=False)

    # Notifications
    enableWhatsAppReminders = Column(Boolean, default=True)
    reminderDaysBefore      = Column(Integer, default=3)

    createdAt = Column(DateTime(timezone=True), default=func.now())
    updatedAt = Column(DateTime(timezone=True), default=func.now(), onupdate=func.now())

    gym = relationship("Gym", backref="settings")


# ─────────────────────────────────────────────────────────────────────────────
# Expense
# ─────────────────────────────────────────────────────────────────────────────



class MemberPricing(Base):
    __tablename__ = "MemberPricing"
    __table_args__ = (
        Index("uq_member_pricing", "gymId", "planType", "periodType", unique=True),
    )

    id    = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    gymId = Column(UUID(as_uuid=True), ForeignKey("Gym.id", ondelete="CASCADE"), nullable=False)

    planType    = Column(String, nullable=False)     # Strength, Cardio, etc.
    periodType  = Column(String, nullable=False)     # Monthly, Quarterly, etc.

    basePrice    = Column(MONEY, nullable=False)
    offerDiscount = Column(MONEY, default=0)

    isActive      = Column(Boolean, default=True)

    createdAt = Column(DateTime(timezone=True), default=func.now())
    updatedAt = Column(DateTime(timezone=True), default=func.now(), onupdate=func.now())
    gym = relationship("Gym", backref="memberPricing")

# ─────────────────────────────────────────────────────────────────────────────
# PTPricing  (P2-2: Extracted from PricingConfig)
# ─────────────────────────────────────────────────────────────────────────────



class PTPricing(Base):
    __tablename__ = "PTPricing"
    __table_args__ = (
        Index("uq_pt_pricing", "gymId", "planType", "periodType", unique=True),
    )

    id    = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    gymId = Column(UUID(as_uuid=True), ForeignKey("Gym.id", ondelete="CASCADE"), nullable=False)

    planType    = Column(String, nullable=False)     # PT Plan A
    periodType  = Column(String, nullable=False)     # 1 Month, 3 Months

    basePrice    = Column(MONEY, nullable=False)
    offerDiscount = Column(MONEY, default=0)

    isActive      = Column(Boolean, default=True)

    createdAt = Column(DateTime(timezone=True), default=func.now())
    updatedAt = Column(DateTime(timezone=True), default=func.now(), onupdate=func.now())
    gym = relationship("Gym", backref="ptPricing")

# ─────────────────────────────────────────────────────────────────────────────
# ProteinPricing  (P2-2: Extracted from PricingConfig)
# ─────────────────────────────────────────────────────────────────────────────



class ProteinPricing(Base):
    __tablename__ = "ProteinPricing"
    __table_args__ = (
        Index("uq_protein_pricing", "gymId", "brandName", unique=True),
    )

    id    = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    gymId = Column(UUID(as_uuid=True), ForeignKey("Gym.id", ondelete="CASCADE"), nullable=False)

    brandName   = Column(String, nullable=False)

    basePrice    = Column(MONEY, nullable=False, default=0)
    marginType   = Column(String, nullable=True)   # percentage | fixed
    marginValue  = Column(MONEY, nullable=True)
    offerDiscount = Column(MONEY, default=0)
        
    isActive      = Column(Boolean, default=True)

    createdAt = Column(DateTime(timezone=True), default=func.now())
    updatedAt = Column(DateTime(timezone=True), default=func.now(), onupdate=func.now())
    gym = relationship("Gym", backref="proteinPricing")


# ─────────────────────────────────────────────────────────────────────────────
# AuditLog  (append-only change tracking)
#
# P13 PARTITIONING PLAN:
# At 2,500 writes/day × 365 days = 912,500 rows/year.
# After ~6 months, queries without a createdAt filter will scan all rows.
#
# When ready to partition (6-12 months of data):
# 1. Run: `alembic revision --autogenerate -m "partition_auditlog_by_month"`
# 2. In the migration, use:
#    op.execute("""
#        CREATE TABLE "AuditLog_partitioned" (LIKE "AuditLog" INCLUDING ALL)
#        PARTITION BY RANGE ("createdAt");
#        -- Create monthly child partitions
#        CREATE TABLE "AuditLog_2026_03" PARTITION OF "AuditLog_partitioned"
#            FOR VALUES FROM ('2026-03-01') TO ('2026-04-01');
#        -- ... etc.
#        -- Then: INSERT INTO "AuditLog_partitioned" SELECT * FROM "AuditLog";
#        -- Then: DROP TABLE "AuditLog"; ALTER TABLE "AuditLog_partitioned" RENAME TO "AuditLog";
#    """)
# 3. Use a pg_cron job to CREATE monthly partitions 30 days in advance.
#
# The (gymId, createdAt) composite index below is designed for the partition key.
# ─────────────────────────────────────────────────────────────────────────────



class TermsAndConditions(Base):
    __tablename__ = "TermsAndConditions"
    __table_args__ = (
        Index("ix_terms_gym_id", "gymId"),
    )

    id    = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    gymId = Column(UUID(as_uuid=True), ForeignKey("Gym.id"), nullable=False)

    text      = Column(Text, nullable=False)
    sortOrder = Column(Integer, default=0)
    isActive  = Column(Boolean, default=True)

    createdAt = Column(DateTime(timezone=True), default=func.now())
    updatedAt = Column(DateTime(timezone=True), default=func.now(), onupdate=func.now())

    gym           = relationship("Gym")
    # SW-4: junction table replaces ARRAY(String) — enables composite-index lookups
    termsAppliesTo = relationship("TermsAppliesTo", back_populates="term",
                                  cascade="all, delete-orphan", lazy="selectin")

    @property
    def appliesTo(self) -> list:
        return [row.applyTarget for row in self.termsAppliesTo]


class TermsAppliesTo(Base):
    """SW-4: Junction table for TermsAndConditions.appliesTo targets."""
    __tablename__ = "TermsAppliesTo"
    __table_args__ = (
        Index("ix_terms_applies_term_target", "termId", "applyTarget"),
    )

    id          = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    termId      = Column(UUID(as_uuid=True),
                         ForeignKey("TermsAndConditions.id", ondelete="CASCADE"),
                         nullable=False)
    applyTarget = Column(String(50), nullable=False)

    term = relationship("TermsAndConditions", back_populates="termsAppliesTo")


# ─────────────────────────────────────────────────────────────────────────────
# WhatsAppTemplate
# ─────────────────────────────────────────────────────────────────────────────



class WhatsAppTemplate(Base):
    __tablename__ = "WhatsAppTemplate"
    __table_args__ = (
        Index("ix_whatsapp_gym_id",   "gymId"),
        # One template per type per gym.  Prevents duplicates from concurrent
        # ensure_default_templates() calls (called on every GET /whatsapp-templates).
        Index("uq_whatsapp_gym_type", "gymId", "templateType", unique=True),
    )

    id    = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    gymId = Column(UUID(as_uuid=True), ForeignKey("Gym.id"), nullable=False)

    templateType    = Column(String, nullable=False)   # Admission | Re-Admission | Renewal | Protein
    messageTemplate = Column(Text, nullable=False)
    isActive        = Column(Boolean, default=True)

    createdAt = Column(DateTime(timezone=True), default=func.now())
    updatedAt = Column(DateTime(timezone=True), default=func.now(), onupdate=func.now())

    gym = relationship("Gym", backref="whatsappTemplates")


# ─── Archive Schema ─────────────────────────────────────────────────────────────


