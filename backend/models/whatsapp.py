from uuid import uuid4

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    Column,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    Numeric,
    String,
    Text,
    func,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import relationship

from core.database import Base


class WhatsAppConnection(Base):
    """Stores one WhatsApp provider connection for a gym or for the platform."""

    __tablename__ = "WhatsAppConnection"
    __table_args__ = (
        CheckConstraint("status IN ('CONNECTED', 'ERROR')", name="ck_wa_conn_status"),
        CheckConstraint("\"paidBy\" IN ('OWNER', 'PLATFORM')", name="ck_wa_conn_paid_by"),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    gymId = Column(UUID(as_uuid=True), ForeignKey("Gym.id"), nullable=True, unique=True)

    provider = Column(String, nullable=False, default="FAST2SMS")
    apiKeyEncrypted = Column(Text, nullable=False)
    apiKeyLast4 = Column(String(4), nullable=False)

    phoneNumberId = Column(String, nullable=False, unique=True)
    wabaId = Column(String, nullable=True)
    displayNumber = Column(String, nullable=True)
    displayName = Column(String, nullable=True)
    qualityRating = Column(String, nullable=True)
    messagingLimit = Column(String, nullable=True)

    status = Column(String, nullable=False, default="CONNECTED")
    lastError = Column(Text, nullable=True)
    lastCheckedAt = Column(DateTime(timezone=True), nullable=True)
    balance = Column(Numeric(12, 4), nullable=True)

    webhookId = Column(String, nullable=True)
    webhookSecret = Column(String, nullable=True)

    dailyLimit = Column(Integer, nullable=False, default=200)
    paidBy = Column(String, nullable=False, default="OWNER")

    createdAt = Column(DateTime(timezone=True), default=func.now())
    updatedAt = Column(DateTime(timezone=True), default=func.now(), onupdate=func.now())

    gym = relationship("Gym")


class WhatsAppStandardTemplate(Base):
    """Stores standard WhatsApp templates written by the superadmin."""

    __tablename__ = "WhatsAppStandardTemplate"
    __table_args__ = (
        Index("uq_wa_std_tpl_use_version", "use", "version", unique=True),
        CheckConstraint(
            # TEST, BILL and BILL_TEXT are retired. Old rows can still have them.
            "use IN ('ADMISSION', 'RE_ADMISSION', 'RENEWAL', 'PROTEIN', "
            "'PLAN_BEFORE', 'PLAN_EXPIRY', 'PLAN_GRACE', 'TEST', 'BILL', 'BILL_TEXT')",
            name="ck_wa_std_tpl_use",
        ),
        CheckConstraint(
            "category IN ('UTILITY', 'MARKETING')",
            name="ck_wa_std_tpl_category",
        ),
        CheckConstraint(
            "\"headerType\" IN ('NONE', 'IMAGE')",
            name="ck_wa_std_tpl_header_type",
        ),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    use = Column(String, nullable=False)
    version = Column(Integer, nullable=False)
    name = Column(String, nullable=False, unique=True)
    language = Column(String, nullable=False, default="en")
    category = Column(String, nullable=False, default="UTILITY")
    body = Column(Text, nullable=False)
    variables = Column(JSONB, nullable=False, default=list)
    samples = Column(JSONB, nullable=False, default=dict)
    headerType = Column(String, nullable=False, default="NONE")
    isPublished = Column(Boolean, nullable=False, default=False)

    createdAt = Column(DateTime(timezone=True), default=func.now())
    updatedAt = Column(DateTime(timezone=True), default=func.now(), onupdate=func.now())


class WhatsAppApiTemplate(Base):
    """Tracks template approval status for one WhatsApp connection."""

    __tablename__ = "WhatsAppApiTemplate"
    __table_args__ = (
        Index("uq_wa_api_tpl_conn_std", "connectionId", "standardTemplateId", unique=True),
        CheckConstraint(
            "status IN ('PENDING', 'APPROVED', 'REJECTED', 'PAUSED', 'DISABLED', 'MISSING')",
            name="ck_wa_api_tpl_status",
        ),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    connectionId = Column(
        UUID(as_uuid=True),
        ForeignKey("WhatsAppConnection.id", ondelete="CASCADE"),
        nullable=False,
    )
    standardTemplateId = Column(
        UUID(as_uuid=True),
        ForeignKey("WhatsAppStandardTemplate.id", ondelete="RESTRICT"),
        nullable=False,
    )
    providerTemplateId = Column(String, nullable=True)
    status = Column(String, nullable=False, default="PENDING")
    category = Column(String, nullable=True)
    rejectReason = Column(Text, nullable=True)
    submittedAt = Column(DateTime(timezone=True), nullable=True)
    lastCheckedAt = Column(DateTime(timezone=True), nullable=True)

    connection = relationship("WhatsAppConnection")
    standardTemplate = relationship("WhatsAppStandardTemplate")


class WhatsAppMessage(Base):
    """Stores queued and sent WhatsApp messages and their delivery status."""

    __tablename__ = "WhatsAppMessage"
    __table_args__ = (
        Index("ix_wa_msg_status_next_attempt", "status", "nextAttemptAt"),
        Index("ix_wa_msg_gym_created", "gymId", "createdAt"),
        CheckConstraint(
            "status IN ('QUEUED', 'SENDING', 'ACCEPTED', 'SENT', 'DELIVERED', 'READ', 'FAILED', 'UNKNOWN', 'CANCELLED')",
            name="ck_wa_msg_status",
        ),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    connectionId = Column(
        UUID(as_uuid=True),
        ForeignKey("WhatsAppConnection.id", ondelete="SET NULL"),
        nullable=True,
    )
    gymId = Column(UUID(as_uuid=True), ForeignKey("Gym.id", ondelete="SET NULL"), nullable=True)
    memberId = Column(UUID(as_uuid=True), ForeignKey("Member.id", ondelete="SET NULL"), nullable=True)
    invoiceId = Column(UUID(as_uuid=True), ForeignKey("Invoice.id", ondelete="SET NULL"), nullable=True)
    apiTemplateId = Column(
        UUID(as_uuid=True),
        ForeignKey("WhatsAppApiTemplate.id", ondelete="SET NULL"),
        nullable=True,
    )

    kind = Column(String, nullable=False, default="TEST")
    phone = Column(String, nullable=False)
    params = Column(JSONB, nullable=True)
    status = Column(String, nullable=False, default="QUEUED")

    dedupeKey = Column(String, nullable=False, unique=True)
    requestId = Column(String, nullable=True, index=True)
    wamid = Column(String, nullable=True, index=True)

    errorCode = Column(String, nullable=True)
    errorMessage = Column(Text, nullable=True)
    attempts = Column(Integer, nullable=False, default=0)
    nextAttemptAt = Column(DateTime(timezone=True), nullable=True)

    costEstimate = Column(Numeric(10, 4), nullable=True)
    costActual = Column(Numeric(10, 4), nullable=True)
    createdBy = Column(String, nullable=True)

    createdAt = Column(DateTime(timezone=True), default=func.now())
    sentAt = Column(DateTime(timezone=True), nullable=True)
    deliveredAt = Column(DateTime(timezone=True), nullable=True)
    readAt = Column(DateTime(timezone=True), nullable=True)
    failedAt = Column(DateTime(timezone=True), nullable=True)


class WhatsAppRate(Base):
    """Stores per-message provider cost by category."""

    __tablename__ = "WhatsAppRate"
    __table_args__ = (
        Index("uq_wa_rate_provider_category", "provider", "category", unique=True),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    provider = Column(String, nullable=False)
    category = Column(String, nullable=False)
    unit = Column(String, nullable=False, default="INR")
    cost = Column(Numeric(10, 4), nullable=False)
