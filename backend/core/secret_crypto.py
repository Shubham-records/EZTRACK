"""Envelope encryption for provider API keys. Never log any secret value."""

import logging

from core.aadhaar_crypto import _fernet, _fernet_previous

logger = logging.getLogger(__name__)


class SecretDecryptionError(Exception):
    """Raised when an encrypted secret cannot be read with any available key."""


def encrypt_secret(plaintext: str) -> str:
    """Encrypt a secret string using envelope encryption."""
    if not plaintext:
        return ""
    from cryptography.fernet import Fernet

    dek = Fernet.generate_key()
    f_dek = Fernet(dek)
    encrypted_data = f_dek.encrypt(plaintext.strip().encode("utf-8")).decode("utf-8")

    f_kek = _fernet()
    encrypted_dek = f_kek.encrypt(dek).decode("utf-8")
    return f"{encrypted_dek}:{encrypted_data}"


def decrypt_secret(ciphertext: str) -> str:
    """Decrypt a secret using the current key or the previous key."""
    if not ciphertext:
        return ""
    try:
        from cryptography.fernet import Fernet

        f_kek = _fernet()
        try:
            if ":" in ciphertext:
                encrypted_dek, encrypted_data = ciphertext.split(":", 1)
                dek = f_kek.decrypt(encrypted_dek.encode("utf-8"))
                return Fernet(dek).decrypt(encrypted_data.encode("utf-8")).decode("utf-8")
            return f_kek.decrypt(ciphertext.encode("utf-8")).decode("utf-8")
        except Exception:
            f_kek_prev = _fernet_previous()
            if f_kek_prev:
                if ":" in ciphertext:
                    encrypted_dek, encrypted_data = ciphertext.split(":", 1)
                    dek = f_kek_prev.decrypt(encrypted_dek.encode("utf-8"))
                    return Fernet(dek).decrypt(encrypted_data.encode("utf-8")).decode("utf-8")
                return f_kek_prev.decrypt(ciphertext.encode("utf-8")).decode("utf-8")
            raise
    except Exception as exc:
        logger.error("Secret decryption failed (exc_type=%s).", type(exc).__name__)
        raise SecretDecryptionError("Saved secret cannot be decrypted.") from exc
