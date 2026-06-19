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

class Member(Base):
    __tablename__ = "Member"
    __table_args__ = (
        Index("ix_member_gym_id",      "gymId"),
        # Enforce unique Aadhaar numbers among active members (via partial index on AadhaarHash)
        Index("uq_member_aadhaar_hash", "AadhaarHash", unique=True,
              postgresql_where=text('"AadhaarHash" IS NOT NULL AND "isDeleted" = false')),
        # SCH-01: Unique to prevent duplicate receipt numbers per gym (enforces CRIT-02 at DB level)
        Index("ix_member_gym_receipt", "gymId", "MembershipReceiptnumber", unique=True),
        # SCH-04: Composite index for status-based dashboard/list queries
        Index("idx_member_gym_status_computed", "gymId", "status_computed",
              postgresql_where=text('"isDeleted" = false')),
        Index("ix_member_gym_nextdue", "gymId", "NextDuedate"),
        # PERF-2: GIN trigram indexes for ILIKE search (requires: CREATE EXTENSION pg_trgm)
        Index("ix_member_name_trgm", "Name", postgresql_using="gin",
              postgresql_ops={"Name": "gin_trgm_ops"}),
        Index("ix_member_mobile_trgm", "Mobile", postgresql_using="gin",
              postgresql_ops={"Mobile": "gin_trgm_ops"}),

        # SCH-07: Status-based partial index for index-backed filtering.
        #
        # WHY NOT GENERATED ALWAYS AS:
        #   PostgreSQL GENERATED columns require IMMUTABLE expressions.
        #   CURRENT_DATE is STABLE (not IMMUTABLE) so the DB will reject:
        #     computed_status TEXT GENERATED ALWAYS AS
        #       (CASE WHEN "NextDuedate" IS NULL THEN 'Inactive'
        #             WHEN "NextDuedate" >= CURRENT_DATE THEN 'Active'
        #             ELSE 'Expired' END) STORED;
        #   A workaround (function-based columns) requires CREATE FUNCTION
        #   with IMMUTABLE marker, which is semantically incorrect for dates.
        #
        # SOLUTION — single partial index covering both Active and Expired status queries.
        # PostgreSQL will automatically use this partial index when
        # the query predicate matches (e.g. `WHERE "NextDuedate" >= current_date`).
        # The hybrid_property.expression is kept as-is for ORM filtering.
        #
        # AUDIT-FIX: Removed ix_member_status_expired (was identical to this index)
        # and ix_member_gym_active (superseded by idx_member_gym_active_v2 below).
        Index(
            "ix_member_status_active",
            "gymId", "NextDuedate",
            postgresql_where=text(
                '"NextDuedate" IS NOT NULL AND "isDeleted" = false'
            ),
        ),
        # Audit 4.3: Fast nightly sweep for member status
        Index(
            "idx_member_status_stale",
            "NextDuedate",
            postgresql_where=text(
                '"isDeleted" = false AND status_computed != \'Expired\''
            ),
        ),
        # SCH-01: Scale / Normalization constraints ensuring E.164 format
        # Prevents messy inputs breaking duplicate detection & WhatsApp links
        CheckConstraint(
            "\"Mobile\" IS NULL OR \"Mobile\" ~ '^\\+[1-9]\\d{6,14}$'",
            name="ck_member_mobile_e164"
        ),
        CheckConstraint(
            "\"Whatsapp\" IS NULL OR \"Whatsapp\" ~ '^\\+[1-9]\\d{6,14}$'", 
            name="ck_member_whatsapp_e164"
        ),
        # PB-01: Optimized dashboard index
        Index("idx_member_gym_active_v2", "gymId", "NextDuedate",
              postgresql_where=text('"isDeleted" = false')),
    )

    id    = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    gymId = Column(UUID(as_uuid=True), ForeignKey("Gym.id"), nullable=False)

    Name                    = Column(String, nullable=False)
    MembershipReceiptnumber = Column(Integer, nullable=True)
    Gender                  = Column(String, nullable=True)
    Age                     = Column(Integer, nullable=True)

    # FIX: AccessStatus removed (was deprecated — popped from every response)
    # FIX: MembershipStatus stored column removed — use computed_status exclusively

    height = Column(Float, nullable=True)
    weight = Column(Integer, nullable=True)

    DateOfJoining  = Column(Date, nullable=True)
    DateOfReJoin   = Column(Date, nullable=True)
    Billtype       = Column(String, nullable=True)
    Address        = Column(String, nullable=True)

    # FIX: Phone numbers stored as String — BigInteger silently drops leading zeros
    # and cannot store international numbers.
    Whatsapp = Column(String(15), nullable=True)
    Mobile   = Column(String(15), nullable=True)

    # SCH-07: Aadhaar ENCRYPTED at rest using Fernet AES-128 (core/aadhaar_crypto.py).
    # The column stores Fernet ciphertext (base64 ~200 chars), never plaintext.
    # API responses return 'XXXX-XXXX-NNNN' via mask_aadhaar().
    Aadhaar     = Column(String(300), nullable=True)   # Fernet ciphertext
    # AadhaarHash: HMAC-SHA256 for duplicate detection (WHERE AadhaarHash = ?).
    # Cannot be reversed — used only for dedup, never returned to clients.
    AadhaarHash = Column(String(64), nullable=True, index=True)

    PlanPeriod = Column(String, nullable=True)
    PlanType   = Column(String, nullable=True)

    NextDuedate          = Column(Date, nullable=True)
    Remark               = Column(String, nullable=True)
    extraDays            = Column(Integer, nullable=True, default=0)
    agreeTerms           = Column(Boolean, default=False)

    # Object storage — profile photo URL (Supabase / R2 / S3)
    # FIX: replaced LargeBinary imageData with a URL column
    imageStorageKey = Column(String, nullable=True) # the raw S3/Supabase key
    imageUrl        = Column(String, nullable=True)   # signed URL generated on demand
    imageUrlExpiry  = Column(DateTime(timezone=True), nullable=True)
    hasImage        = Column(Boolean, default=False)  # fast flag for list endpoints

    # Multi-branch support
    branchId = Column(UUID(as_uuid=True), ForeignKey("Branch.id"), nullable=True)

    lastEditedBy        = Column(String, nullable=True)
    lastEditedByUserId  = Column(UUID(as_uuid=True), ForeignKey("User.id", ondelete="SET NULL"), nullable=True)
    editReason          = Column(String, nullable=True)

    createdAt = Column(DateTime(timezone=True), default=func.now())
    updatedAt = Column(DateTime(timezone=True), default=func.now(), onupdate=func.now())

    # SCH-08: Soft-delete — never hard-delete members (audit trail, unpaid invoices)
    isDeleted = Column(Boolean, default=False, index=True)
    deletedAt = Column(DateTime(timezone=True), nullable=True)

    # SW-08: Trigger-maintained status column — indexable, unlike the hybrid_property.
    # Updated by trg_member_status_computed on INSERT/UPDATE of NextDuedate.
    # Nightly refresh via: SELECT refresh_member_status_computed();
    status_computed = Column(String(10), default="Inactive", index=False)  # indexed via ix_member_gym_status_computed

    gym     = relationship("Gym")
    invoices = relationship("Invoice", back_populates="member")
    branch  = relationship("Branch")

    # ── Computed membership status ────────────────────────────────────────────
    # SW-08: The stored `status_computed` column is the authoritative source.
    # Updated by trg_member_status_computed on INSERT/UPDATE; nightly sweep via
    # refresh_member_status_computed(). The hybrid_property exposes it for ORM
    # filtering; the Python-side path simply reads the stored column.

    @hybrid_property
    def computed_status(self):
        return self.status_computed

    @computed_status.expression
    def computed_status(cls):
        return case(
            (cls.NextDuedate.is_(None), "Inactive"),
            (cls.NextDuedate >= func.current_date(), "Active"),
            else_="Expired",
        )



# ─────────────────────────────────────────────────────────────────────────────
# ProteinStock  (product catalogue entry)
# ─────────────────────────────────────────────────────────────────────────────



