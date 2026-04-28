"""
Formatting utilities for EZTRACK.
Combines date and phone parsing functions.
"""
import re
from datetime import date, datetime
from typing import Optional, Union


def parse_date(value: Optional[Union[str, date]]) -> Optional[date]:
    """
    Parse a date from string (DD/MM/YYYY or YYYY-MM-DD) or pass through date objects.
    Returns None for invalid/empty values.
    """
    if value is None:
        return None
    if isinstance(value, date):
        return value
    if isinstance(value, datetime):
        return value.date()
    if not isinstance(value, str) or not value.strip():
        return None
    
    value = value.strip()
    
    # Try DD/MM/YYYY first (the user's preferred format)
    for fmt in ("%d/%m/%Y", "%Y-%m-%d", "%d-%m-%Y"):
        try:
            return datetime.strptime(value, fmt).date()
        except ValueError:
            continue
    
    return None


def format_date(value: Optional[date], fmt: str = "%d/%m/%Y") -> Optional[str]:
    """
    Format a date object to string. Default: DD/MM/YYYY.
    Returns None if value is None.
    """
    if value is None:
        return None
    if isinstance(value, datetime):
        value = value.date()
    if isinstance(value, date):
        return value.strftime(fmt)
    return None



def safe_orm_to_dict(orm_obj, allowed_fields) -> dict:
    """LOW-D-05: Extract only allowed fields from an ORM object, adding _id alias.
    Prevents leaking SQLAlchemy internals, gymId, or future schema additions."""
    d = {k: getattr(orm_obj, k, None) for k in allowed_fields}
    d['_id'] = orm_obj.id
    return d


def normalize_phone(phone: str, default_country_code: str = "91") -> Optional[str]:
    """
    SCH-01: Normalize a phone number to E.164 format.
    Strips spaces, dashes, parentheses.
    If no leading '+', adds '+' and the default country code if missing.
    Returns None if the phone is empty or highly invalid.
    """
    if not phone:
        return None
        
    # Strip all non-digit and non-plus characters
    cleaned = re.sub(r'[^\d+]', '', str(phone))
    
    if not cleaned:
        return None

    # If it already starts with a plus, assume it's fully qualified
    if cleaned.startswith('+'):
        return cleaned
        
    # If it starts with country code (e.g. 91) but no plus
    if cleaned.startswith(default_country_code) and len(cleaned) > 10:
        return f"+{cleaned}"
        
    # Otherwise, assume it's a local number and append + and country code
    # e.g., 9876543210 -> +919876543210
    return f"+{default_country_code}{cleaned}"
