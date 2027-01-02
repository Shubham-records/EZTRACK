"""
Default values for the gym settings.

The GymSettings model, the API schema and the routers all read this list.
Change a default only here. This module must not import other app modules.
"""
from types import MappingProxyType

GYM_SETTINGS_DEFAULTS = MappingProxyType({
    # General
    "currency": "INR",
    "dateFormat": "DD/MM/YYYY",
    "timezone": "Asia/Kolkata",
    "financialYearStart": "April",

    # GST
    "enableGST": False,
    "memberGSTPercent": 18.0,
    "admissionGSTPercent": 18.0,
    "reAdmissionGSTPercent": 18.0,
    "renewalGSTPercent": 18.0,
    "proteinGSTPercent": 18.0,
    "gstin": None,
    "showGSTBreakup": True,
    "hsnService": "99979",
    "hsnGoods": "21069099",

    # Billing
    "invoicePrefix": "EZT-",
    "receiptPrefix": "RCP-",
    "invoiceStartNumber": 1,
    "showLogoOnInvoice": True,

    # Stock
    "lowStockThreshold": 5,
    "reorderPoint": 10,
    "expiryWarningDays": 30,
    "expiryRange": 7,
    "postExpiryGraceDays": 7,
    "admissionExpiryDays": 365,
    "readmissionDiscount": 50,
    "admissionFee": 0.0,
    "reAdmissionFee": 0.0,

    # Personal Training
    "enablePersonalTraining": False,

    # Notifications
    "enableWhatsAppReminders": True,
    "reminderDaysBefore": 3,
    "whatsappSendMode": "MANUAL",  # MANUAL or AUTO
    "whatsappLowBalance": 50.0,  # rupees
})

# These fields are whole numbers of 1 or more. A stored value below 1 is old data.
MIN_ONE_FIELDS = frozenset({
    "expiryRange",
    "postExpiryGraceDays",
    "admissionExpiryDays",
    "expiryWarningDays",
    "reminderDaysBefore",
    "lowStockThreshold",
    "reorderPoint",
    "invoiceStartNumber",
})


def effective_setting(settings, key):
    """Give the value that the app uses for one setting.

    ``settings`` is None, a GymSettings row or the cached copy of a row.
    A missing value gets the default. A value below 1 in a MIN_ONE_FIELDS field also does.
    An empty text, or only spaces, also does. A field with a null default (gstin) stays as stored.
    """
    value = getattr(settings, key, None)
    default = GYM_SETTINGS_DEFAULTS[key]
    empty_text = isinstance(value, str) and not value.strip() and default is not None
    if value is None or empty_text or (key in MIN_ONE_FIELDS and value < 1):
        return default
    return value
