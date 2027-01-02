from uuid import uuid4
from sqlalchemy import (
    Boolean,
    CheckConstraint,
    Column,
    Date,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    JSON,
    Numeric,
    String,
    Text,
    func,
    literal_column,
    text,
)
from sqlalchemy.dialects.postgresql import UUID
from sqlalchemy.orm import relationship

from core.database import Base

MONEY = Numeric(12, 2)


class MigrationJob(Base):
    """Stores one import draft or completed migration run for a gym."""

    __tablename__ = "MigrationJob"
    __table_args__ = (
        Index("ix_migration_job_gym_id", "gymId"),
        Index(
            "uq_migration_job_gym_cat_draft",
            "gymId",
            "category",
            unique=True,
            postgresql_where=text("status = 'DRAFT'"),
        ),
        CheckConstraint(
            "status IN ('DRAFT', 'IMPORTED', 'UNDONE')",
            name="ck_migration_job_status",
        ),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    gymId = Column(UUID(as_uuid=True), ForeignKey("Gym.id"), nullable=False)

    category = Column(String, nullable=False, default="supplement")
    status = Column(String, nullable=False, default="DRAFT")
    steps = Column(JSON, nullable=True)
    result = Column(JSON, nullable=True)
    createdBy = Column(String, nullable=True)

    createdAt = Column(DateTime(timezone=True), default=func.now())
    updatedAt = Column(DateTime(timezone=True), default=func.now(), onupdate=func.now())
    importedAt = Column(DateTime(timezone=True), nullable=True)
    undoneAt = Column(DateTime(timezone=True), nullable=True)

    gym = relationship("Gym")


class KhataCustomer(Base):
    """Stores a credit ledger customer for a gym."""

    __tablename__ = "KhataCustomer"
    __table_args__ = (
        Index("ix_khata_customer_gym_id", "gymId"),
        Index(
            "uq_khata_customer_gym_name_phone",
            "gymId",
            "phone",
            literal_column(r"lower(btrim(regexp_replace(name, E'\\s+', ' ', 'g')))"),
            unique=True,
            postgresql_where=text('phone IS NOT NULL AND "isDeleted" = false'),
        ),
        Index(
            "uq_khata_customer_gym_source_key",
            "gymId",
            "sourceKey",
            unique=True,
            postgresql_where=text('"sourceKey" IS NOT NULL AND "isDeleted" = false'),
        ),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    gymId = Column(UUID(as_uuid=True), ForeignKey("Gym.id"), nullable=False)

    name = Column(String, nullable=False)
    phone = Column(String, nullable=True)
    notes = Column(Text, nullable=True)
    memberId = Column(UUID(as_uuid=True), ForeignKey("Member.id", ondelete="SET NULL"), nullable=True)
    migrationJobId = Column(UUID(as_uuid=True), ForeignKey("MigrationJob.id", ondelete="SET NULL"), nullable=True)
    sourceKey = Column(String, nullable=True)

    isDeleted = Column(Boolean, default=False, index=True)
    deletedAt = Column(DateTime(timezone=True), nullable=True)

    createdAt = Column(DateTime(timezone=True), default=func.now())
    updatedAt = Column(DateTime(timezone=True), default=func.now(), onupdate=func.now())

    gym = relationship("Gym")
    member = relationship("Member")
    migrationJob = relationship("MigrationJob")
    entries = relationship("KhataEntry", back_populates="customer", cascade="all, delete-orphan")
    sales = relationship("KhataSale", back_populates="customer", cascade="all, delete-orphan")


class KhataEntry(Base):
    """Stores one GAVE or GOT credit entry for a Khata customer."""

    __tablename__ = "KhataEntry"
    __table_args__ = (
        Index("ix_khata_entry_gym_id", "gymId"),
        Index("ix_khata_entry_gym_customer_date", "gymId", "customerId", "entryDate"),
        Index(
            "uq_khata_entry_gym_source_key",
            "gymId",
            "sourceKey",
            unique=True,
            postgresql_where=text('"sourceKey" IS NOT NULL AND "isDeleted" = false'),
        ),
        CheckConstraint("amount > 0", name="ck_khata_entry_amount_positive"),
        CheckConstraint("\"entryType\" IN ('GAVE', 'GOT')", name="ck_khata_entry_type"),
        CheckConstraint("source IN ('MANUAL', 'OLD_RECORD')", name="ck_khata_entry_source"),
        CheckConstraint("category IN ('SUPPLEMENT', 'MEMBER')", name="ck_khata_entry_category"),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    gymId = Column(UUID(as_uuid=True), ForeignKey("Gym.id"), nullable=False)
    customerId = Column(UUID(as_uuid=True), ForeignKey("KhataCustomer.id", ondelete="CASCADE"), nullable=False)

    entryType = Column(String, nullable=False)  # GAVE | GOT
    amount = Column(MONEY, nullable=False)
    entryDate = Column(Date, nullable=False, default=func.current_date())
    seq = Column(Integer, nullable=False, default=0, server_default=text("0"))
    note = Column(Text, nullable=True)
    paymentMode = Column(String, nullable=True)
    source = Column(String, nullable=False, default="MANUAL")  # MANUAL | OLD_RECORD
    category = Column(String, nullable=False, default="SUPPLEMENT", server_default=text("'SUPPLEMENT'"))  # SUPPLEMENT | MEMBER
    migrationJobId = Column(UUID(as_uuid=True), ForeignKey("MigrationJob.id", ondelete="SET NULL"), nullable=True)
    sourceKey = Column(String, nullable=True)
    createdBy = Column(String, nullable=True)

    isDeleted = Column(Boolean, default=False, index=True)
    deletedAt = Column(DateTime(timezone=True), nullable=True)

    createdAt = Column(DateTime(timezone=True), default=func.now())
    updatedAt = Column(DateTime(timezone=True), default=func.now(), onupdate=func.now())

    gym = relationship("Gym")
    customer = relationship("KhataCustomer", back_populates="entries")
    migrationJob = relationship("MigrationJob")


class KhataSale(Base):
    """Stores one imported old sale record separate from Invoice."""

    __tablename__ = "KhataSale"
    __table_args__ = (
        Index("ix_khata_sale_gym_id", "gymId"),
        Index("ix_khata_sale_gym_customer", "gymId", "customerId"),
        Index(
            "uq_khata_sale_gym_source_key",
            "gymId",
            "sourceKey",
            unique=True,
            postgresql_where=text('"sourceKey" IS NOT NULL AND "isDeleted" = false'),
        ),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    gymId = Column(UUID(as_uuid=True), ForeignKey("Gym.id"), nullable=False)
    customerId = Column(UUID(as_uuid=True), ForeignKey("KhataCustomer.id", ondelete="CASCADE"), nullable=True)

    customerName = Column(String, nullable=True)
    billNumber = Column(String, nullable=True)
    saleDate = Column(Date, nullable=True)
    total = Column(MONEY, nullable=False, default=0)
    received = Column(MONEY, nullable=False, default=0)
    paymentMode = Column(String, nullable=True)
    status = Column(String, nullable=True)
    itemMatchStatus = Column(String, nullable=True)
    migrationJobId = Column(UUID(as_uuid=True), ForeignKey("MigrationJob.id", ondelete="SET NULL"), nullable=True)
    sourceKey = Column(String, nullable=True)

    isDeleted = Column(Boolean, default=False, index=True)
    deletedAt = Column(DateTime(timezone=True), nullable=True)

    createdAt = Column(DateTime(timezone=True), default=func.now())

    gym = relationship("Gym")
    customer = relationship("KhataCustomer", back_populates="sales")
    migrationJob = relationship("MigrationJob")
    items = relationship("KhataSaleItem", back_populates="sale", cascade="all, delete-orphan")


class KhataSaleItem(Base):
    """Stores one line item of an imported KhataSale."""

    __tablename__ = "KhataSaleItem"
    __table_args__ = (
        Index("ix_khata_sale_item_sale_id", "saleId"),
    )

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    saleId = Column(UUID(as_uuid=True), ForeignKey("KhataSale.id", ondelete="CASCADE"), nullable=False)

    name = Column(String, nullable=False)
    quantity = Column(Numeric(12, 2), nullable=False, default=1)
    price = Column(MONEY, nullable=False, default=0)
    amount = Column(MONEY, nullable=False, default=0)
    matchedBy = Column(String, nullable=True)  # FILE | LINE_ORDER | USER

    sale = relationship("KhataSale", back_populates="items")
