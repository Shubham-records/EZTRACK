from core.gym_settings_defaults import GYM_SETTINGS_DEFAULTS as _D
from schemas.base import AppBaseModel as BaseModel, UUIDStr
from typing import Optional
from datetime import datetime


class GymSettingsBase(BaseModel):
    # General
    currency: Optional[str] = _D["currency"]
    dateFormat: Optional[str] = _D["dateFormat"]
    timezone: Optional[str] = _D["timezone"]
    financialYearStart: Optional[str] = _D["financialYearStart"]
    
    # GST
    enableGST: Optional[bool] = _D["enableGST"]
    memberGSTPercent: Optional[float] = _D["memberGSTPercent"]
    admissionGSTPercent: Optional[float] = _D["admissionGSTPercent"]
    reAdmissionGSTPercent: Optional[float] = _D["reAdmissionGSTPercent"]
    renewalGSTPercent: Optional[float] = _D["renewalGSTPercent"]
    proteinGSTPercent: Optional[float] = _D["proteinGSTPercent"]
    gstin: Optional[str] = _D["gstin"]
    showGSTBreakup: Optional[bool] = _D["showGSTBreakup"]
    hsnService: Optional[str] = _D["hsnService"]
    hsnGoods: Optional[str] = _D["hsnGoods"]
    
    # Billing
    invoicePrefix: Optional[str] = _D["invoicePrefix"]
    receiptPrefix: Optional[str] = _D["receiptPrefix"]
    invoiceStartNumber: Optional[int] = _D["invoiceStartNumber"]
    showLogoOnInvoice: Optional[bool] = _D["showLogoOnInvoice"]
    
    # Stock
    lowStockThreshold: Optional[int] = _D["lowStockThreshold"]
    reorderPoint: Optional[int] = _D["reorderPoint"]
    expiryWarningDays: Optional[int] = _D["expiryWarningDays"]
    expiryRange: Optional[int] = _D["expiryRange"]
    postExpiryGraceDays: Optional[int] = _D["postExpiryGraceDays"] # Grace period for expiry alerts
    admissionExpiryDays: Optional[int] = _D["admissionExpiryDays"] # Admission expiry
    readmissionDiscount: Optional[int] = _D["readmissionDiscount"] # Readmission discount %
    admissionFee: Optional[float] = _D["admissionFee"]
    reAdmissionFee: Optional[float] = _D["reAdmissionFee"]
    enablePersonalTraining: Optional[bool] = _D["enablePersonalTraining"]
    
    # Notifications
    enableWhatsAppReminders: Optional[bool] = _D["enableWhatsAppReminders"]
    reminderDaysBefore: Optional[int] = _D["reminderDaysBefore"]
    whatsappSendMode: Optional[str] = _D["whatsappSendMode"]
    whatsappLowBalance: Optional[float] = _D["whatsappLowBalance"]


class GymSettingsCreate(GymSettingsBase):
    pass


class GymSettingsUpdate(GymSettingsBase):
    pass


class GymSettingsResponse(GymSettingsBase):
    id: UUIDStr
    gymId: UUIDStr
    createdAt: datetime
    updatedAt: datetime

    class Config:
        from_attributes = True


# ─── SW-08: Typed schemas for bulk pricing endpoints ─────────────────────────
# Replaces raw `dict` params on the 3 bulk pricing POST endpoints.
# Uses Dict[str, Dict[str, Any]] to preserve the flexible matrix format the
# frontend sends while still enforcing a typed, validated wrapper object.

from typing import Dict, Any


class BulkPricingMatrixRequest(BaseModel):
    """SW-08: Typed body for POST /settings/pricing/member-matrix/bulk.
    Expected shape: { "Strength": { "Monthly": 1000, "Quarterly": 2700 }, ... }
    """
    matrix: Dict[str, Dict[str, Any]]


class BulkProteinPricingRequest(BaseModel):
    """SW-08: Typed body for POST /settings/pricing/protein-defaults/bulk.
    Expected shape: { "ON": { "marginType": "percentage", "marginValue": 15 }, ... }
    """
    matrix: Dict[str, Dict[str, Any]]


class BulkPTPricingRequest(BaseModel):
    """SW-08: Typed body for POST /settings/pricing/pt-matrix/bulk.
    Expected shape: { "1-on-1": { "Monthly": 3000 }, ... }
    """
    matrix: Dict[str, Dict[str, Any]]

