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
    hmac_hash = hash_aadhaar(raw_aadhaar, gym_id=member.gymId)
    member.Aadhaar = encrypted
    member.AadhaarHash = hmac_hash

    # On API response:
    masked = mask_aadhaar(decrypt_aadhaar(member.Aadhaar))

    # Dedup check (before creating member):
    h = hash_aadhaar(raw_aadhaar, gym_id=gym_id)
    existing = db.query(Member).filter(Member.AadhaarHash == h, Member.gymId == gym_id).first()
"""

import base64
import hashlib
import hmac
import logging
import os
import tempfile

logger = logging.getLogger(__name__)


class AadhaarDecryptionError(Exception):
    """
    SEC-5.3: Raised when Aadhaar ciphertext cannot be decrypted with any available key.
    Callers must catch this and handle explicitly — never silently swallow it.
    Possible causes:
    - Key rotation without migrating ciphertexts and no ENCRYPTION_KEY_PREVIOUS set
    - Corrupted ciphertext in the DB
    - Bulk-import stored plaintext instead of ciphertext (historical bug SW-03)
    """


# SEC-5.3: Configurable circuit breaker threshold.
# If decrypt failures exceed this count, /health returns 503 to trigger alerts.
AADHAAR_DECRYPT_FAILURE_THRESHOLD = int(
    os.getenv("AADHAAR_DECRYPT_FAILURE_THRESHOLD", "50")
)

# SEC-MEDIUM (Issue #30): Multi-process decryption failure counter.
# Replaced per-process in-memory list [0] with a machine-local file counter using fcntl.
# This ensures that when running behind Uvicorn/Gunicorn with multiple workers,
# /api/health returns the aggregate count across all processes.
_COUNTER_FILE = os.path.join(tempfile.gettempdir(), "eztrack_aadhaar_decrypt_fails.cnt")

def _increment_decrypt_failures():
    try:
        import fcntl
        with open(_COUNTER_FILE, 'a+') as f:
            fcntl.flock(f, fcntl.LOCK_EX)
            f.seek(0)
            val = f.read().strip()
            count = int(val) if val else 0
            f.seek(0)
            f.truncate()
            f.write(str(count + 1))
            fcntl.flock(f, fcntl.LOCK_UN)
    except Exception:
        pass

def get_decrypt_failures() -> int:
    try:
        with open(_COUNTER_FILE, 'r') as f:
            return int(f.read().strip())
    except Exception:
        return 0

# ─── Key derivation ───────────────────────────────────────────────────────────

def _derive_fernet_key(env_var_name="ENCRYPTION_KEY") -> bytes | None:
    """
    Derive a 32-byte key from ENCRYPTION_KEY env var (64 hex chars).
    Returns URL-safe base64-encoded 32-byte key (Fernet requirement).
    """
    from core.config import settings
    raw_hex = getattr(settings, env_var_name, None)
    if not raw_hex or len(raw_hex) < 32:
        if env_var_name == "ENCRYPTION_KEY":
            raise RuntimeError(
                "ENCRYPTION_KEY env var must be set to at least 64 hex characters "
                "(32 bytes). Generate with: python3 -c \"import secrets; print(secrets.token_hex(32))\""
            )
        return None
    key_bytes = bytes.fromhex(raw_hex[:64])
    return base64.urlsafe_b64encode(key_bytes)


# ─── Cached singletons — initialized once at first use ────────────────────────

_FERNET_INSTANCE = None
_FERNET_PREVIOUS_INSTANCE = None
_HMAC_KEY_INSTANCE = None


def _fernet():
    """Return a cached Fernet instance (created once, reused for all calls)."""
    global _FERNET_INSTANCE
    if _FERNET_INSTANCE is None:
        try:
            from cryptography.fernet import Fernet
            _FERNET_INSTANCE = Fernet(_derive_fernet_key("ENCRYPTION_KEY"))
        except ImportError:
            raise RuntimeError(
                "cryptography package is required for Aadhaar encryption. "
                "Run: pip install cryptography"
            )
    return _FERNET_INSTANCE

def _fernet_previous():
    """Return a cached Fernet instance for the previous key, or None."""
    global _FERNET_PREVIOUS_INSTANCE
    if _FERNET_PREVIOUS_INSTANCE is None:
        try:
            from cryptography.fernet import Fernet
            key = _derive_fernet_key("ENCRYPTION_KEY_PREVIOUS")
            if key:
                _FERNET_PREVIOUS_INSTANCE = Fernet(key)
            else:
                _FERNET_PREVIOUS_INSTANCE = False # use False to indicate none
        except Exception:
            _FERNET_PREVIOUS_INSTANCE = False
    return _FERNET_PREVIOUS_INSTANCE if _FERNET_PREVIOUS_INSTANCE else None

def _hmac_key() -> bytes:
    """Return a cached HMAC key (derived once from ENCRYPTION_KEY)."""
    global _HMAC_KEY_INSTANCE
    if _HMAC_KEY_INSTANCE is None:
        from core.config import settings
        raw_hex = getattr(settings, "ENCRYPTION_KEY", "")
        if len(raw_hex) < 64:
            raise RuntimeError(
                "ENCRYPTION_KEY env var must be set to at least 64 hex characters "
                "for secure HMAC key derivation."
            )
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

    SEC-5.3 FIX: Raises AadhaarDecryptionError on failure instead of returning
    empty string. Callers MUST catch AadhaarDecryptionError and handle explicitly
    (e.g. return masked null to the API, log the error, alert ops).

    Silent data loss of a regulated government ID violates fail-loud principles.
    An empty-string return is indistinguishable from "no Aadhaar stored" at the
    API layer, hiding key-rotation failures from operators.
    """
    if not ciphertext:
        return ""
    try:
        from cryptography.fernet import Fernet
        f_kek = _fernet()

        try:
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
            f_kek_prev = _fernet_previous()
            if f_kek_prev:
                if ":" in ciphertext:
                    encrypted_dek, encrypted_data = ciphertext.split(":", 1)
                    dek = f_kek_prev.decrypt(encrypted_dek.encode())
                    f_dek = Fernet(dek)
                    return f_dek.decrypt(encrypted_data.encode()).decode()
                else:
                    return f_kek_prev.decrypt(ciphertext.encode()).decode()
            raise
    except Exception as exc:
        # SEC-5.3 FIX: Increment failure counter for circuit-breaker monitoring.
        _increment_decrypt_failures()
        failures = get_decrypt_failures()
        logger.error(
            "SEC-06: Aadhaar decryption failed (exc_type=%s, total_failures=%d). "
            "Possible causes: key rotation without migration, plaintext stored by "
            "bulk importer (SW-03/SW-04), or corrupted ciphertext. "
            "Investigate immediately. RAISING AadhaarDecryptionError.",
            type(exc).__name__,
            failures,
        )
        # SEC-5.3: Raise instead of returning "". Callers must handle explicitly.
        raise AadhaarDecryptionError(
            f"Aadhaar decryption failed after {failures} total failures. "
            f"Check ENCRYPTION_KEY / ENCRYPTION_KEY_PREVIOUS configuration."
        ) from exc


def hash_aadhaar(plaintext: str, gym_id: str = "") -> str:
    """
    Produce a deterministic HMAC-SHA256 hex digest of the Aadhaar number.
    Used exclusively for duplicate detection (WHERE AadhaarHash = ?).
    Cannot be reversed to the original value.

    PII-HMAC-FIX: `gym_id` is prepended to the HMAC message so the digest is
    gym-scoped. Without this, the same Aadhaar would produce the same hash
    across all tenants — enabling cross-tenant fingerprinting if the hash column
    were ever exposed.  Callers MUST pass `gym_id` for new records.

    MIGRATION NOTE: Existing records have hashes computed without `gym_id`
    (gym_id="" is backward-compatible; old lookups still use the empty prefix).
    Run `UPDATE "Member" SET "AadhaarHash" = recompute_v2_hash("Aadhaar", "gymId")`
    once the migration helper function is deployed to re-scope all existing hashes.
    Until then, dedup searches pass gym_id to produce v2 hashes but old records
    will not match — they're a tolerable miss until the migration runs.
    """
    if not plaintext:
        return ""
    key = _hmac_key()
    # Prefix with gym_id so cross-tenant fingerprinting requires both the key AND the gymId
    scoped_msg = (gym_id + ":" + plaintext.strip()).encode()
    h = hmac.new(key, scoped_msg, hashlib.sha256)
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
