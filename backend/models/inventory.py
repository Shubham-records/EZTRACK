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

class ProteinStock(Base):
    __tablename__ = "ProteinStock"
    __table_args__ = (
        Index("ix_protein_gym_id", "gymId"),
    )

    id    = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    gymId = Column(UUID(as_uuid=True), ForeignKey("Gym.id"), nullable=False)

    # SCH-NEW-01: Year and Month string columns REMOVED.
    # Previously: Year = Column(String), Month = Column(String, e.g. "March")
    # Problems: string-sorted, locale-dependent, duplicate of lot-level purchaseDate.
    # Fix: use ProteinLot.purchaseDate (Date column) for all month/year grouping.
    Brand       = Column(String, nullable=True)
    ProductName = Column(String, nullable=True)
    Flavour     = Column(String, nullable=True)
    Weight      = Column(String, nullable=True)
    Quantity    = Column(Integer, default=0)   # synced from sum of ProteinLot.quantity (DB trigger)
    MRPPrice    = Column(MONEY, default=0)     # ARCH-03: was Float
    LandingPrice = Column(MONEY, default=0)
    Remark      = Column(String, nullable=True)

    MarginPrice  = Column(MONEY, nullable=True)
    OfferPrice   = Column(MONEY, nullable=True)
    SellingPrice = Column(MONEY, nullable=True)
    ProfitAmount = Column(MONEY, nullable=True)   # SellingPrice - LandingPrice per unit
    ExpiryDate   = Column(Date, nullable=True)
    StockThreshold = Column(Integer, default=5)

    # Object storage — product image URL (Supabase / R2 / S3)
    # FIX: replaced LargeBinary imageData with a URL column
    imageUrl      = Column(String, nullable=True)
    hasImage      = Column(Boolean, default=False)

    # Multi-branch support
    branchId = Column(UUID(as_uuid=True), ForeignKey("Branch.id"), nullable=True)

    isDeleted = Column(Boolean, default=False, index=True)
    deletedAt = Column(DateTime(timezone=True), nullable=True)

    createdAt = Column(DateTime(timezone=True), default=func.now())
    updatedAt = Column(DateTime(timezone=True), default=func.now(), onupdate=func.now())

    gym    = relationship("Gym")
    branch = relationship("Branch")
    lots   = relationship("ProteinLot", back_populates="protein",
                          cascade="all, delete-orphan")


# ─────────────────────────────────────────────────────────────────────────────
# ProteinLot  (individual purchase batches for a product)
# ─────────────────────────────────────────────────────────────────────────────



class ProteinLot(Base):
    __tablename__ = "ProteinLot"
    __table_args__ = (
        Index("ix_lot_gym_protein", "gymId", "proteinId"),
        # SCH-REC-04 (P2-6): Financial/Inventory integrity constraints
        CheckConstraint("quantity >= 0", name="ck_proteinlot_qty_positive"),
        CheckConstraint("\"purchasePrice\" >= 0 OR \"purchasePrice\" IS NULL", name="ck_proteinlot_price_positive"),
    )

    id        = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    gymId     = Column(UUID(as_uuid=True), ForeignKey("Gym.id"),          nullable=False)
    proteinId = Column(UUID(as_uuid=True), ForeignKey("ProteinStock.id"), nullable=False)

    lotNumber     = Column(String, nullable=True)
    quantity      = Column(Integer, default=0)
    purchasePrice = Column(MONEY, nullable=True)   # ARCH-03: was Float
    sellingPrice  = Column(MONEY, nullable=True)
    marginType    = Column(String, nullable=True)   # percentage | fixed
    marginValue   = Column(MONEY, nullable=True)
    offerPrice    = Column(MONEY, nullable=True)
    expiryDate    = Column(Date, nullable=True)
    # SCH-NEW-01: Added purchaseDate replacing ProteinStock.Year/Month string columns.
    # Use this for monthly/yearly inventory grouping: GROUP BY date_trunc('month', purchaseDate)
    purchaseDate  = Column(Date, nullable=True)

    isDeleted = Column(Boolean, default=False, index=True)
    deletedAt = Column(DateTime(timezone=True), nullable=True)

    createdAt = Column(DateTime(timezone=True), default=func.now())
    updatedAt = Column(DateTime(timezone=True), default=func.now(), onupdate=func.now())

    protein = relationship("ProteinStock", back_populates="lots")
    gym     = relationship("Gym", backref="proteinLots")


# GymDailySummary removed — stats are computed live via 4-CTE query on every
# GET /api/dashboard/stats request. Frontend polls every 60s via setInterval.
# If Redis is added in the future, cache at the application layer (not DB table).


# ─────────────────────────────────────────────────────────────────────────────
# GymSettings  (per-gym configuration — cache for 10 min via core/cache.py)
# ─────────────────────────────────────────────────────────────────────────────



