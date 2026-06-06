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

class AuditQueue(Base):
    """
    P2-6 Database-backed queue for Audit Log buffering.
    A background worker will process rows from this via `FOR UPDATE SKIP LOCKED`.
    """
    __tablename__ = "AuditQueue"

    id = Column(Integer, primary_key=True, autoincrement=True)
    payload = Column(JSONB, nullable=False)
    createdAt = Column(DateTime(timezone=True), default=func.now())
    processingAt = Column(DateTime(timezone=True), nullable=True)



class AuditLog(Base):
    __tablename__ = "AuditLog"
    __table_args__ = (
        # SCH-01: Optimized time-range queries (chronological traversal)
        Index("idx_audit_gym_created_desc", "gymId", text('"createdAt" DESC')),
        # Secondary: entity-level lookup (e.g. 'show all changes to Member abc123')
        Index("ix_audit_gym_entity",  "gymId", "entityType", "entityId"),
        # P13: createdAt-only index for partition pruning and cleanup queries
        Index("ix_audit_created_at",  "createdAt"),
        # SW-02: Native PostgreSQL range partitioning by month
        {"postgresql_partition_by": 'RANGE ("createdAt")'}
    )

    # SW-10: Composite PK (id, createdAt) is required by PostgreSQL range partitioning.
    # NEVER add a single-column FK to AuditLog.id from another table —
    # any referencing table must include both columns in the FK.
    id        = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    createdAt = Column(DateTime(timezone=True), primary_key=True, default=func.now())
    
    gymId  = Column(UUID(as_uuid=True), ForeignKey("Gym.id"), nullable=False)

    entityType = Column(String, nullable=False)   # Member | ProteinStock | Invoice | Expense
    entityId   = Column(String, nullable=False)
    action     = Column(String, nullable=False)   # CREATE | UPDATE | DELETE

    # Diff only: { "fieldName": { "from": oldValue, "to": newValue } }
    changes = Column(JSON, nullable=True)

    userId    = Column(String, nullable=True)
    userName  = Column(String, nullable=True)
    ipAddress = Column(String, nullable=True)

    gym = relationship("Gym", backref="auditLogs")


# ─────────────────────────────────────────────────────────────────────────────
# TermsAndConditions
# ─────────────────────────────────────────────────────────────────────────────



class SoftDeleteArchive(Base):
    """
    WA-03: Archive table for soft-deleted rows older than 90 days.
    Keeps hot tables clean and prevents index bloat, while preserving a
    long-term audit trail of deleted data.
    """
    __tablename__ = "SoftDeleteArchives"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    gymId = Column(String, index=True)
    originalTable = Column(String, index=True, nullable=False)
    originalId = Column(String, index=True, nullable=False)
    
    # Store the entire row as JSON string to avoid schema migrations
    payload = Column(Text, nullable=False)
    
    deletedAt = Column(DateTime(timezone=True))
    archivedAt = Column(DateTime(timezone=True), default=func.now())



