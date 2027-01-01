"""Abstract WhatsApp provider contract, result types, and provider factory."""

from abc import ABC, abstractmethod
from dataclasses import dataclass
from decimal import Decimal
import os
import sys
from typing import Optional

from core.config import settings


class ProviderErrorKind:
    AUTH = "AUTH"
    PERMISSION = "PERMISSION"
    BALANCE = "BALANCE"
    INVALID = "INVALID"
    TEMPORARY = "TEMPORARY"
    UNKNOWN = "UNKNOWN"


class ProviderError(Exception):
    """Normalized error raised by a WhatsApp provider adapter."""

    def __init__(self, code: str, message: str, kind: str = ProviderErrorKind.UNKNOWN):
        self.code = str(code)
        self.message = message
        self.kind = kind
        super().__init__(message)


@dataclass
class BalanceResult:
    balance: Decimal
    currency: str = "INR"


@dataclass
class PhoneNumberInfo:
    phone_number_id: str
    waba_id: str
    display_number: Optional[str] = None
    display_name: Optional[str] = None
    quality_rating: Optional[str] = None
    messaging_limit: Optional[str] = None


@dataclass
class TemplateInfo:
    provider_template_id: Optional[str]
    name: str
    status: str
    category: Optional[str] = None
    reject_reason: Optional[str] = None


@dataclass
class SendResult:
    request_id: Optional[str]
    wamid: Optional[str]
    status: str = "ACCEPTED"


@dataclass
class MessageReportResult:
    request_id: Optional[str]
    wamid: Optional[str]
    status: str
    error_code: Optional[str] = None
    error_message: Optional[str] = None
    cost_actual: Optional[Decimal] = None


@dataclass
class WebhookCreateResult:
    webhook_id: str


class WhatsAppProvider(ABC):
    """Abstract interface for WhatsApp messaging providers."""

    @abstractmethod
    async def get_balance(self) -> BalanceResult:
        """Return the account wallet balance."""

    @abstractmethod
    async def list_numbers(self) -> list[PhoneNumberInfo]:
        """List WhatsApp phone numbers registered on the account."""

    @abstractmethod
    async def create_template(
        self,
        waba_id: str,
        name: str,
        language: str,
        category: str,
        components: list[dict],
    ) -> TemplateInfo:
        """Submit a template for approval."""

    @abstractmethod
    async def list_templates(self, waba_id: str) -> list[TemplateInfo]:
        """List templates and their approval status."""

    @abstractmethod
    async def create_media_handle(
        self,
        phone_number_id: str,
        file_bytes: bytes,
        file_name: str,
        mime_type: str = "image/png",
    ) -> str:
        """Upload a sample file for template approval and return its handle."""

    @abstractmethod
    async def upload_media(
        self,
        phone_number_id: str,
        file_bytes: bytes,
        file_name: str,
        mime_type: str = "image/png",
    ) -> str:
        """Upload a media file for sending and return its media ID."""

    @abstractmethod
    async def send_template_message(
        self,
        phone_number_id: str,
        to_phone: str,
        template_name: str,
        language: str,
        components: list[dict],
        duplicate_key: str,
    ) -> SendResult:
        """Send a template message with duplicate protection."""

    @abstractmethod
    async def get_message_report(self, request_id: str) -> MessageReportResult:
        """Fetch delivery status for a sent message."""

    @abstractmethod
    async def create_webhook(
        self,
        phone_number_id: str,
        url: str,
        secret: str,
        name: str = "EZTRACK",
    ) -> WebhookCreateResult:
        """Create a delivery webhook for a phone number."""

    @abstractmethod
    async def delete_webhook(self, webhook_id: str) -> None:
        """Delete a delivery webhook."""


def is_real_provider_mode() -> bool:
    """Return True only when real mode is active and tests are not running."""
    if "pytest" in sys.modules or os.getenv("PYTEST_CURRENT_TEST"):
        return False

    mode = (getattr(settings, "WHATSAPP_PROVIDER_MODE", None) or "").strip().lower()
    if mode:
        return mode == "real"

    render_env = (os.getenv("RENDER") or "").strip().lower()
    return render_env not in ("", "0", "false", "no")


def get_provider(name: str, api_key: str) -> WhatsAppProvider:
    """Build a WhatsAppProvider instance for the given provider name and key."""
    provider_name = (name or "FAST2SMS").strip().upper()
    if provider_name != "FAST2SMS":
        raise ProviderError(
            "UNSUPPORTED_PROVIDER",
            f"Unsupported WhatsApp provider: {provider_name}.",
            ProviderErrorKind.INVALID,
        )

    if not is_real_provider_mode():
        from services.whatsapp.fake import FakeProvider

        return FakeProvider(api_key=api_key)

    from services.whatsapp.fast2sms import Fast2SmsProvider

    return Fast2SmsProvider(api_key=api_key)
