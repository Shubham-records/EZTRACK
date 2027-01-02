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
from core.gym_settings_defaults import GYM_SETTINGS_DEFAULTS as _D

MONEY = Numeric(12, 2)

class GymSettings(Base):
    __tablename__ = "GymSettings"

    id    = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    gymId = Column(UUID(as_uuid=True), ForeignKey("Gym.id"), nullable=False, unique=True)

    # General
    currency           = Column(String, default=_D["currency"])
    dateFormat         = Column(String, default=_D["dateFormat"])
    timezone           = Column(String, default=_D["timezone"])
    financialYearStart = Column(String, default=_D["financialYearStart"])

    # GST
    enableGST        = Column(Boolean, default=_D["enableGST"])
    memberGSTPercent = Column(Numeric(5, 2), default=_D["memberGSTPercent"])    # percentage, not currency
    admissionGSTPercent   = Column(Numeric(5, 2), default=_D["admissionGSTPercent"])
    reAdmissionGSTPercent = Column(Numeric(5, 2), default=_D["reAdmissionGSTPercent"])
    renewalGSTPercent     = Column(Numeric(5, 2), default=_D["renewalGSTPercent"])
    proteinGSTPercent = Column(Numeric(5, 2), default=_D["proteinGSTPercent"])
    gstin            = Column(String, nullable=True)
    showGSTBreakup   = Column(Boolean, default=_D["showGSTBreakup"])
    hsnService       = Column(String, default=_D["hsnService"])
    hsnGoods         = Column(String, default=_D["hsnGoods"])

    # Billing
    invoicePrefix      = Column(String, default=_D["invoicePrefix"])
    receiptPrefix      = Column(String, default=_D["receiptPrefix"])
    invoiceStartNumber = Column(Integer, default=_D["invoiceStartNumber"])
    showLogoOnInvoice  = Column(Boolean, default=_D["showLogoOnInvoice"])

    # Stock
    lowStockThreshold   = Column(Integer, default=_D["lowStockThreshold"])
    reorderPoint        = Column(Integer, default=_D["reorderPoint"])
    expiryWarningDays   = Column(Integer, default=_D["expiryWarningDays"])
    expiryRange         = Column(Integer, default=_D["expiryRange"])
    postExpiryGraceDays = Column(Integer, default=_D["postExpiryGraceDays"])
    admissionExpiryDays = Column(Integer, default=_D["admissionExpiryDays"])
    readmissionDiscount = Column(Integer, default=_D["readmissionDiscount"])
    admissionFee        = Column(MONEY, default=_D["admissionFee"])   # ARCH-03
    reAdmissionFee      = Column(MONEY, default=_D["reAdmissionFee"])

    # Personal Training
    enablePersonalTraining = Column(Boolean, default=_D["enablePersonalTraining"])

    # Notifications
    enableWhatsAppReminders = Column(Boolean, default=_D["enableWhatsAppReminders"])
    reminderDaysBefore      = Column(Integer, default=_D["reminderDaysBefore"])
    whatsappSendMode        = Column(String, default=_D["whatsappSendMode"])
    whatsappLowBalance      = Column(MONEY, default=_D["whatsappLowBalance"])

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

    templateType    = Column(String, nullable=False)   # Admission | Re-Admission | Renewal | Protein | Membership Expiring | Membership Expired
    messageTemplate = Column(Text, nullable=False)
    isActive        = Column(Boolean, default=True)

    createdAt = Column(DateTime(timezone=True), default=func.now())
    updatedAt = Column(DateTime(timezone=True), default=func.now(), onupdate=func.now())

    gym = relationship("Gym", backref="whatsappTemplates")


# ─── Archive Schema ─────────────────────────────────────────────────────────────


