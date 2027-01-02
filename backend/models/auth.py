import uuid
from uuid import uuid4
from sqlalchemy import func
from sqlalchemy.dialects.postgresql import ARRAY, UUID
from sqlalchemy import (
    Column, Integer, String, Float, Boolean, Date, ForeignKey,
    Text, JSON, Index, DateTime, Numeric, CheckConstraint, UniqueConstraint,
    ForeignKeyConstraint, text
)
from sqlalchemy.orm import relationship, validates
from sqlalchemy.ext.hybrid import hybrid_property
from datetime import date
from core.database import Base

MONEY = Numeric(12, 2)

class Gym(Base):
    __tablename__ = "Gym"

    id         = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    gymname    = Column(String, nullable=False)
    email      = Column(String, unique=True, nullable=False)
    username   = Column(String, nullable=False)  # SW-2: global unique removed — email is the tenant identifier
    password   = Column(String, nullable=False)
    slug       = Column(String, unique=True, nullable=True, index=True)  # URL-safe gym identifier for staff login & future subdomains


    # Soft-delete (SaaS safety — never hard-delete immediately)
    isDeleted    = Column(Boolean, default=False, nullable=False)
    deletedAt    = Column(DateTime(timezone=True), nullable=True)
    deleteReason = Column(String, nullable=True)

    createdAt  = Column(DateTime(timezone=True), default=func.now())
    updatedAt  = Column(DateTime(timezone=True), default=func.now(), onupdate=func.now())

    # RR-1: Removed never-traversed lazy="noload" back-references for Member, ProteinStock,
    # Invoice, TermsAndConditions — they added ORM mapper overhead with zero query benefit.
    # RR-2: Explicit back_populates for subscription (replaces implicit backref).
    users        = relationship("User",            back_populates="gym", lazy="noload")
    subscription = relationship("GymSubscription", back_populates="gym", uselist=False, lazy="noload")


# SEC-1: Prevent hard deletes of Gym — must soft-delete instead
from sqlalchemy import event

@event.listens_for(Gym, "before_delete")
def prevent_gym_hard_delete(mapper, connection, target):
    raise RuntimeError(
        f"Hard delete of Gym {target.id} is not allowed. "
        "Set isDeleted=True and deletedAt=datetime.utcnow() instead."
    )


# ─────────────────────────────────────────────────────────────────────────────
# GymSubscription  (SaaS plan/limits — stubbed for future billing)
# ─────────────────────────────────────────────────────────────────────────────



class GymMemberCounter(Base):
    """HIGH-B-08: Atomic per-gym counter for MembershipReceiptnumber assignment."""
    __tablename__ = "GymMemberCounter"

    gymId   = Column(UUID(as_uuid=True), ForeignKey("Gym.id", ondelete="CASCADE"), primary_key=True)
    nextSeq = Column(Integer, nullable=False, default=1)


class GymSubscription(Base):
    """
    SaaS plan limits.  Enforced via core/subscription.py::check_plan_limit().

    Enforced resources: members (maxMembers), staff (maxStaff), branches (maxBranches).
    NOT enforced: invoices, ProteinStock — these are transactions/inventory, not seats.
    See check_plan_limit docstring for rationale (SCH-07).
    """
    __tablename__ = "GymSubscription"

    id          = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    gymId       = Column(UUID(as_uuid=True), ForeignKey("Gym.id"), unique=True, nullable=False)

    plan        = Column(String, default="free")     # free | starter | pro | enterprise
    status      = Column(String, default="active", index=True)   # active | past_due | cancelled | trial

    maxBranches = Column(Integer, default=1)
    maxMembers  = Column(Integer, default=200)
    maxStaff    = Column(Integer, default=3)

    trialEndsAt   = Column(DateTime(timezone=True), nullable=True)
    currentPeriodStart = Column(DateTime(timezone=True), nullable=True)
    currentPeriodEnd   = Column(DateTime(timezone=True), nullable=True)

    # External billing reference (Razorpay / Stripe subscription id)
    externalSubId = Column(String, nullable=True, index=True)

    # Platform tier linkage & lifecycle enforcement metadata
    planTierId     = Column(UUID(as_uuid=True), ForeignKey("PlanTier.id", ondelete="SET NULL"), nullable=True)
    purgeAfter     = Column(DateTime(timezone=True), nullable=True)
    readOnlyReason = Column(String, nullable=True)

    createdAt   = Column(DateTime(timezone=True), default=func.now())
    updatedAt   = Column(DateTime(timezone=True), default=func.now(), onupdate=func.now())

    gym      = relationship("Gym", back_populates="subscription")  # RR-2: explicit, no hidden backref
    planTier = relationship("PlanTier", lazy="noload")


# ─────────────────────────────────────────────────────────────────────────────
# User  (staff accounts within a gym)
# ─────────────────────────────────────────────────────────────────────────────



class User(Base):
    __tablename__ = "User"
    __table_args__ = (
        Index("ix_user_gym_id",       "gymId"),
        # SCH-NEW-05: Enforce valid role values at DB level
        CheckConstraint("role IN ('OWNER', 'MANAGER', 'STAFF')", name="ck_user_role"),
        # Issue-7 fix: composite unique so UserBranchAccess can FK reference (id, gymId).
        # PostgreSQL requires the referenced columns to have a unique constraint.
        UniqueConstraint("id", "gymId", name="uq_user_id_gymid"),
    )

    id       = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    gymId    = Column(UUID(as_uuid=True), ForeignKey("Gym.id"), nullable=False)

    username    = Column(String, nullable=False)
    password    = Column(String, nullable=False)
    role        = Column(String, default="STAFF")        # OWNER | MANAGER | STAFF
    permissions = Column(ARRAY(String), nullable=True)   # granular permission list

    # Profile fields
    fullName       = Column(String, nullable=True)
    phone          = Column(String, nullable=True)
    email          = Column(String, nullable=True)
    address        = Column(String, nullable=True)
    gender         = Column(String, nullable=True)
    dob            = Column(String, nullable=True)
    joiningDate    = Column(String, nullable=True)
    documentType   = Column(String, nullable=True)
    documentNumber = Column(String, nullable=True)
    documentUrl    = Column(String, nullable=True)
    photoUrl       = Column(String, nullable=True)

    # SW-9: activeBranchId removed — never reliably used for authz; carry in JWT or request param instead
    isActive = Column(Boolean, default=True)
    deletedAt = Column(DateTime(timezone=True), nullable=True)

    createdAt = Column(DateTime(timezone=True), default=func.now())
    updatedAt = Column(DateTime(timezone=True), default=func.now(), onupdate=func.now())

    gym  = relationship("Gym")
    branchAccess = relationship("UserBranchAccess", back_populates="user",
                                cascade="all, delete-orphan",
                                lazy="selectin",
                                foreign_keys="[UserBranchAccess.userId, UserBranchAccess.gymId]")

    @property
    def branchIds(self):
        """P1-8: Dynamic property replaces the old JSON column."""
        return [ba.branchId for ba in self.branchAccess]


# ─────────────────────────────────────────────────────────────────────────────
# UserBranchAccess  (P12: replaces User.branchIds JSON — normalized junction table)
# ─────────────────────────────────────────────────────────────────────────────



class UserBranchAccess(Base):
    """
    Normalized junction table for user-to-branch access control.

    Benefits:
    - SQL query: 'which users can access branch X' is a simple JOIN
    - Foreign key integrity on Branch.id
    - Index on branchId enables fast branch-level access control checks
    - Per-branch role overrides (e.g. MANAGER at HQ, STAFF at satellite)
    """
    __tablename__ = "UserBranchAccess"
    __table_args__ = (
        Index("ix_uba_user_id",   "userId"),
        Index("ix_uba_branch_id", "branchId"),
        # Prevent duplicate access rows for the same user+branch pair
        Index("uq_uba_user_branch", "userId", "branchId", unique=True),
        # Issue-7 fix: replace the subquery-based CheckConstraint (not enforced by PG
        # for subselects) with a proper composite ForeignKeyConstraint referencing
        # User(id, gymId).  This guarantees at the DB level that userId and gymId on
        # this row always refer to the same User, preventing corrupt RLS context.
        ForeignKeyConstraint(
            ["userId", "gymId"],
            ["User.id", "User.gymId"],
            name="fk_uba_user_gym",
            ondelete="CASCADE",
        ),
    )

    id       = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    userId   = Column(UUID(as_uuid=True), ForeignKey("User.id"),   nullable=False)
    branchId = Column(UUID(as_uuid=True), ForeignKey("Branch.id"), nullable=False)
    # SW-5: gymId is derivable via userId→User.gymId but retained here to support
    # future PostgreSQL RLS row-policies that filter directly on this table's gymId column.
    # Until RLS policies are added, this column adds one FK + one index per row.
    # If RLS is never implemented, remove this column and derive gymId through the User JOIN.
    gymId    = Column(UUID(as_uuid=True), ForeignKey("Gym.id"),    nullable=False)

    # Optional: per-branch role override (None = inherit from User.role)
    # e.g. a MANAGER at HQ may be STAFF at Satellite branch
    roleOverride = Column(String, nullable=True)  # OWNER | MANAGER | STAFF | None

    grantedAt = Column(DateTime(timezone=True), default=func.now())
    grantedBy = Column(String, nullable=True)  # username of granting OWNER

    user   = relationship("User",   back_populates="branchAccess",
                          foreign_keys="[UserBranchAccess.userId, UserBranchAccess.gymId]")
    branch = relationship("Branch", backref="userAccess")
    gym    = relationship("Gym", overlaps="branchAccess,user")    # RR-3: removed backref="userBranchAccess" — query directly via gymId FK



# ─────────────────────────────────────────────────────────────────────────────
# RefreshToken  (SEC-03: short-lived access tokens + revocable refresh tokens)
# ─────────────────────────────────────────────────────────────────────────────



class RefreshToken(Base):
    """
    Stores refresh tokens for gym owners and staff.
    Access tokens are short-lived (30 min). Refresh tokens live 7 days.
    On logout, the refresh token is revoked (isRevoked=True).
    The token stored here is the SHA-256 hash of the actual token string
    so raw token values never appear in the database.

    SEC-12: Token family rotation for theft detection:
    - Each login creates a new token family (random UUID).
    - On refresh, the new token inherits the same family.
    - If a revoked token from the same family is reused, ALL tokens
      in that family are revoked — indicating the original was stolen.
    """
    __tablename__ = "RefreshToken"
    __table_args__ = (
        Index("ix_refresh_family",  "tokenFamily"),
        Index("ix_refresh_token_super_admin_id", "superAdminId"),
        # SCH-01: Cleanup/revocation index for current active tokens
        Index("idx_refresh_gym_revoked", "gymId", "isRevoked",
              postgresql_where=text('"isRevoked" = false')),
        # SCH-05: cleanup queries filter on expiresAt < now() — needs index to avoid full table scan
        Index("idx_refresh_expires", "expiresAt"),
        CheckConstraint(
            '("gymId" IS NOT NULL AND "superAdminId" IS NULL) '
            'OR ("gymId" IS NULL AND "superAdminId" IS NOT NULL AND "userId" IS NULL)',
            name="ck_refresh_token_owner",
        ),
    )

    id           = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    gymId        = Column(UUID(as_uuid=True), ForeignKey("Gym.id"), nullable=True)
    userId       = Column(UUID(as_uuid=True), ForeignKey("User.id"), nullable=True)  # null = gym owner
    superAdminId = Column(UUID(as_uuid=True), ForeignKey("SuperAdmin.id", ondelete="CASCADE"), nullable=True)

    tokenHash    = Column(String(64), nullable=False)   # SHA-256 hex of the raw token
    tokenFamily  = Column(String, nullable=False, default=lambda: str(uuid4()))  # SEC-12: rotation family UUID
    isRevoked    = Column(Boolean, default=False)
    expiresAt    = Column(DateTime(timezone=True), nullable=False)

    createdAt  = Column(DateTime(timezone=True), default=func.now())

    gym        = relationship("Gym")
    user       = relationship("User")
    superadmin = relationship("SuperAdmin")


# ─────────────────────────────────────────────────────────────────────────────
# LoginIdentity  (Global case-insensitive username/email uniqueness & lookup)
# ─────────────────────────────────────────────────────────────────────────────

class LoginIdentity(Base):
    """Global case-insensitive login identifier registry (username or email)."""
    __tablename__ = "LoginIdentity"
    __table_args__ = (
        CheckConstraint("kind IN ('username', 'email')", name="ck_login_identity_kind"),
        CheckConstraint(
            '("gymId" IS NOT NULL AND "superAdminId" IS NULL) '
            'OR ("gymId" IS NULL AND "superAdminId" IS NOT NULL AND "userId" IS NULL)',
            name="ck_login_identity_owner",
        ),
        Index("ix_login_identity_gym_id", "gymId"),
        Index("ix_login_identity_user_id", "userId"),
        Index("ix_login_identity_super_admin_id", "superAdminId"),
    )

    identifier   = Column(String, primary_key=True)
    kind         = Column(String(16), nullable=False)  # "username" | "email"
    gymId        = Column(UUID(as_uuid=True), ForeignKey("Gym.id", ondelete="CASCADE"), nullable=True)
    userId       = Column(UUID(as_uuid=True), ForeignKey("User.id", ondelete="CASCADE"), nullable=True)
    superAdminId = Column(UUID(as_uuid=True), ForeignKey("SuperAdmin.id", ondelete="CASCADE"), nullable=True)
    createdAt    = Column(DateTime(timezone=True), default=func.now(), nullable=False)

    gym        = relationship("Gym")
    user       = relationship("User")
    superadmin = relationship("SuperAdmin")

    @validates("identifier")
    def _normalize_identifier(self, _key: str, value: str) -> str:
        return value.strip().lower() if isinstance(value, str) else value


# ─────────────────────────────────────────────────────────────────────────────
# OTPStore  (SEC-VULN-04: Store OTP server-side to prevent brute forcing)
# ─────────────────────────────────────────────────────────────────────────────

class OTPStore(Base):
    """
    Stores OTP hashes server-side to prevent offline cracking.
    Enables tracking of failed attempts to lock out brute-force attacks.
    """
    __tablename__ = "OTPStore"
    __table_args__ = (
        CheckConstraint("\"tokenType\" IN ('otp', 'reset', 'otp_discarded')", name="ck_otpstore_token_type"),
        # SCH-25: Composite index for OTP lookup query: WHERE email=? AND tokenType=? AND expiresAt>NOW()
        Index("ix_otpstore_email_type_expiry", "email", "tokenType", "expiresAt"),
    )

    id              = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    email           = Column(String, index=True, nullable=False)
    otpHash         = Column(String, nullable=True)  # NULL for reset tokens (tokenType='reset')
    tokenType       = Column(String(16), nullable=False, default="otp")  # SEC-HIGH-01: 'otp', 'reset', or 'otp_discarded'
    # VULN-5: lookupTokenHash is the SHA-256 of the raw lookup token returned to the client.
    # The client presents the raw token; the server hashes and looks up by this column.
    # The DB primary key (id) is never exposed externally.
    lookupTokenHash = Column(String, nullable=True, unique=True, index=True)
    attempts        = Column(Integer, default=0, nullable=False)
    expiresAt       = Column(DateTime(timezone=True), nullable=False, index=True)
    createdAt       = Column(DateTime(timezone=True), default=func.now())


# Branch  (physical location within a Gym)
# ─────────────────────────────────────────────────────────────────────────────



class Branch(Base):
    __tablename__ = "Branch"
    __table_args__ = (
        Index("ix_branch_gym_id", "gymId"),        # SW-3: general equality queries on gymId
        # SCH-01: Only ONE default branch per gym.
        # This partial unique index enforces the constraint at the DB level.
        Index(
            "uq_branch_gym_default",
            "gymId",
            unique=True,
            postgresql_where="\"isDefault\" = TRUE",
        ),
    )
    id      = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    gymId   = Column(UUID(as_uuid=True), ForeignKey("Gym.id"), nullable=False)

    name        = Column(String, nullable=False)
    displayName = Column(String, nullable=True)
    address     = Column(Text, nullable=True)
    city        = Column(String, nullable=True)
    state       = Column(String, nullable=True)
    pincode     = Column(String, nullable=True)
    phone       = Column(String, nullable=True)
    phoneCountryCode = Column(String, nullable=True, default="+91")
    whatsapp    = Column(String, nullable=True)
    email       = Column(String, nullable=True)
    slogan      = Column(String, nullable=True)
    website     = Column(String, nullable=True)
    isActive    = Column(Boolean, default=True)
    isDefault   = Column(Boolean, default=False)

    # Soft-delete fields — match the pattern of every other entity (VULN-15)
    isDeleted   = Column(Boolean, default=False, index=True)
    deletedAt   = Column(DateTime(timezone=True), nullable=True)
    deletedBy   = Column(String, nullable=True)   # username of actor

    # Object storage — logo URL (Supabase / R2 / S3)
    logoUrl      = Column(String, nullable=True)   # signed URL generated on demand

    # Invoice PDF signature. The image is a small PNG or JPEG data URL.
    authorizedSignatory = Column(String(80), nullable=True)
    signatureImage      = Column(Text, nullable=True)

    createdAt = Column(DateTime(timezone=True), default=func.now())
    updatedAt = Column(DateTime(timezone=True), default=func.now(), onupdate=func.now())

    gym          = relationship("Gym", backref="branches")
    members      = relationship("Member",       back_populates="branch")
    invoices     = relationship("Invoice",      back_populates="branch")
    proteinStocks = relationship("ProteinStock", back_populates="branch")


# ─────────────────────────────────────────────────────────────────────────────
# Invoice
# ─────────────────────────────────────────────────────────────────────────────


