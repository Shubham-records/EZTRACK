"""
core/aadhaar_crypto.py — Aadhaar Encryption/Decryption
========================================================
SEC-05 / SCH-07: Aadhaar stored encrypted at rest using Fernet (AES-128-CBC + HMAC-SHA256).
The ENCRYPTION_KEY env var (64 hex chars = 32 bytes) is derived into a Fernet key.

Design decisions
----------------
- encrypt(value)          → Envelope encrypted base64 ciphertext (encrypted_dek:encrypted_data)
- decrypt(ciphertext)     → plaintext (never sent to API clients). Supports legacy decryption.
- hash_for_search(value)  → HMAC-SHA256 hex (deterministic, used for dedup search)
  Fernet uses a random IV — you cannot SQL-compare two Fernet ciphertexts.
  We store a *separate* HMAC hash (AadhaarHash column) for dedup detection.
- mask(value)             → "XXXX-XXXX-NNNN" (API response display)

Usage
-----
    from core.aadhaar_crypto import encrypt_aadhaar, decrypt_aadhaar, hash_aadhaar, mask_aadhaar

    # On member CREATE/UPDATE:
    encrypted = encrypt_aadhaar(raw_aadhaar)
    hmac_hash = hash_aadhaar(raw_aadhaar)
    member.Aadhaar = encrypted
    member.AadhaarHash = hmac_hash

    # On API response:
    masked = mask_aadhaar(decrypt_aadhaar(member.Aadhaar))

    # Dedup check (before creating member):
    h = hash_aadhaar(raw_aadhaar)
    existing = db.query(Member).filter(Member.AadhaarHash == h, Member.gymId == gym_id).first()
"""

import base64
import hashlib
import hmac
import logging
import os

logger = logging.getLogger(__name__)

# ─── Key derivation ───────────────────────────────────────────────────────────

def _derive_fernet_key() -> bytes:
    """
    Derive a 32-byte key from ENCRYPTION_KEY env var (64 hex chars).
    Returns URL-safe base64-encoded 32-byte key (Fernet requirement).
    In production, this KEK should be fetched from AWS/GCP Secrets Manager.
    """
    from core.config import settings
    raw_hex = settings.ENCRYPTION_KEY
    if not raw_hex or len(raw_hex) < 32:
        raise RuntimeError(
            "ENCRYPTION_KEY env var must be set to at least 64 hex characters "
            "(32 bytes). Generate with: python3 -c \"import secrets; print(secrets.token_hex(32))\""
        )
    key_bytes = bytes.fromhex(raw_hex[:64])   # take first 32 bytes
    return base64.urlsafe_b64encode(key_bytes)


# ─── Cached singletons — initialized once at first use ────────────────────────

_FERNET_INSTANCE = None
_HMAC_KEY_INSTANCE = None


def _fernet():
    """Return a cached Fernet instance (created once, reused for all calls)."""
    global _FERNET_INSTANCE
    if _FERNET_INSTANCE is None:
        try:
            from cryptography.fernet import Fernet
            _FERNET_INSTANCE = Fernet(_derive_fernet_key())
        except ImportError:
            raise RuntimeError(
                "cryptography package is required for Aadhaar encryption. "
                "Run: pip install cryptography"
            )
    return _FERNET_INSTANCE


def _hmac_key() -> bytes:
    """Return a cached HMAC key (derived once from ENCRYPTION_KEY)."""
    global _HMAC_KEY_INSTANCE
    if _HMAC_KEY_INSTANCE is None:
        from core.config import settings
        raw_hex = settings.ENCRYPTION_KEY
        if len(raw_hex) < 64:
            _HMAC_KEY_INSTANCE = bytes.fromhex(raw_hex.ljust(64, "0"))[:32]
        else:
            _HMAC_KEY_INSTANCE = hashlib.sha256(bytes.fromhex(raw_hex[:64])).digest()
    return _HMAC_KEY_INSTANCE


# ─── Public API ───────────────────────────────────────────────────────────────

def encrypt_aadhaar(plaintext: str) -> str:
    """
    Encrypt a 12-digit Aadhaar number using envelope encryption.
    Generates a DEK, encrypts data with DEK, encrypts DEK with KEK.
    Returns: "encrypted_dek:encrypted_data"
    """
    if not plaintext:
        return plaintext
        
    from cryptography.fernet import Fernet
    # 1. Generate DEK
    dek = Fernet.generate_key()
    f_dek = Fernet(dek)
    
    # 2. Encrypt plaintext with DEK
    encrypted_data = f_dek.encrypt(plaintext.strip().encode()).decode()
    
    # 3. Encrypt DEK with KEK
    f_kek = _fernet()
    encrypted_dek = f_kek.encrypt(dek).decode()
    
    return f"{encrypted_dek}:{encrypted_data}"


def decrypt_aadhaar(ciphertext: str) -> str:
    """
    Decrypt envelope-encrypted Aadhaar (or fallback to legacy).
    """
    if not ciphertext:
        return ""
    try:
        from cryptography.fernet import Fernet
        f_kek = _fernet()
        
        if ":" in ciphertext:
            # Envelope encryption logic
            encrypted_dek, encrypted_data = ciphertext.split(":", 1)
            dek = f_kek.decrypt(encrypted_dek.encode())
            f_dek = Fernet(dek)
            return f_dek.decrypt(encrypted_data.encode()).decode()
        else:
            # Legacy direct KEK encryption logic
            return f_kek.decrypt(ciphertext.encode()).decode()
    except Exception:
        logger.warning("Failed to decrypt Aadhaar — returning empty string. Key rotation needed?")
        return ""


def hash_aadhaar(plaintext: str) -> str:
    """
    Produce a deterministic HMAC-SHA256 hex digest of the Aadhaar number.
    Used exclusively for duplicate detection (WHERE AadhaarHash = ?).
    Cannot be reversed to the original value.
    """
    if not plaintext:
        return ""
    key = _hmac_key()
    h = hmac.new(key, plaintext.strip().encode(), hashlib.sha256)
    return h.hexdigest()


def mask_aadhaar(plaintext: str) -> str:
    """
    Return masked Aadhaar for display: "XXXX-XXXX-NNNN" (last 4 digits visible).
    Safe to include in API responses.
    """
    if not plaintext:
        return None
    digits = plaintext.strip()
    last4 = digits[-4:] if len(digits) >= 4 else "????"
    return f"XXXX-XXXX-{last4}"
