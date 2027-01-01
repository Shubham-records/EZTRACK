"""In-memory fake WhatsApp provider for local development and automated tests."""

from decimal import Decimal
from typing import Optional
from uuid import uuid4

from services.whatsapp.provider import (
    BalanceResult,
    MessageReportResult,
    PhoneNumberInfo,
    ProviderError,
    ProviderErrorKind,
    SendResult,
    TemplateInfo,
    WebhookCreateResult,
    WhatsAppProvider,
)


def _default_numbers() -> list[PhoneNumberInfo]:
    return [
        PhoneNumberInfo(
            phone_number_id="pn_fake_1",
            waba_id="waba_fake_1",
            display_number="+919999999999",
            display_name="Fake Gym",
            quality_rating="GREEN",
            messaging_limit="TIER_1K",
        )
    ]


class FakeProvider(WhatsAppProvider):
    """Stateful in-memory WhatsApp provider with test hooks for failures and state."""

    _balance: Decimal = Decimal("500.0000")
    _numbers: list[PhoneNumberInfo] = _default_numbers()
    _templates: dict[tuple[str, str], TemplateInfo] = {}
    _reports: dict[str, MessageReportResult] = {}
    _webhooks: dict[str, dict] = {}
    _sent_messages: list[dict] = []
    _sent_by_dupe: dict[str, SendResult] = {}
    _failures: dict[str, list[ProviderError]] = {}
    _key_failures: dict[str, list[ProviderError]] = {}

    def __init__(self, api_key: str = ""):
        self.api_key = (api_key or "").strip()

    @classmethod
    def reset(cls) -> None:
        cls._balance = Decimal("500.0000")
        cls._numbers = _default_numbers()
        cls._templates = {}
        cls._reports = {}
        cls._webhooks = {}
        cls._sent_messages = []
        cls._sent_by_dupe = {}
        cls._failures = {}
        cls._key_failures = {}

    @classmethod
    def set_balance(cls, amount: Decimal) -> None:
        cls._balance = Decimal(str(amount))

    @classmethod
    def set_numbers(cls, numbers: list[PhoneNumberInfo]) -> None:
        cls._numbers = list(numbers)

    @classmethod
    def queue_failure(cls, method_name: str, error: ProviderError, count: int = 1) -> None:
        queue = cls._failures.setdefault(method_name, [])
        for _ in range(count):
            queue.append(error)

    @classmethod
    def queue_key_failure(cls, api_key: str, error: ProviderError, count: int = 1) -> None:
        queue = cls._key_failures.setdefault(api_key.strip(), [])
        for _ in range(count):
            queue.append(error)

    @classmethod
    def set_template_status(
        cls,
        waba_id: str,
        name: str,
        status: str,
        category: Optional[str] = None,
        reject_reason: Optional[str] = None,
        provider_template_id: Optional[str] = None,
    ) -> None:
        existing = cls._templates.get((waba_id, name))
        cls._templates[(waba_id, name)] = TemplateInfo(
            provider_template_id=provider_template_id or (existing.provider_template_id if existing else f"tpl_{uuid4().hex[:8]}"),
            name=name,
            status=status,
            category=category or (existing.category if existing else "UTILITY"),
            reject_reason=reject_reason,
        )

    @classmethod
    def set_report(cls, request_id: str, report: MessageReportResult) -> None:
        cls._reports[request_id] = report

    @classmethod
    def sent_messages(cls) -> list[dict]:
        return list(cls._sent_messages)

    def _check_call(self, method_name: str) -> None:
        if self.api_key.startswith("bad"):
            raise ProviderError("412", "Invalid API key.", ProviderErrorKind.AUTH)
        key_q = self._key_failures.get(self.api_key)
        if key_q:
            raise key_q.pop(0)
        q = self._failures.get(method_name)
        if q:
            raise q.pop(0)

    async def get_balance(self) -> BalanceResult:
        self._check_call("get_balance")
        return BalanceResult(balance=self._balance, currency="INR")

    async def list_numbers(self) -> list[PhoneNumberInfo]:
        self._check_call("list_numbers")
        return list(self._numbers)

    async def create_template(
        self,
        waba_id: str,
        name: str,
        language: str,
        category: str,
        components: list[dict],
    ) -> TemplateInfo:
        self._check_call("create_template")
        key = (waba_id, name)
        if key in self._templates:
            raise ProviderError("2388024", "Template name already exists.", ProviderErrorKind.INVALID)
        info = TemplateInfo(
            provider_template_id=f"tpl_{uuid4().hex[:10]}",
            name=name,
            status="PENDING",
            category=category,
            reject_reason=None,
        )
        self._templates[key] = info
        return info

    async def list_templates(self, waba_id: str) -> list[TemplateInfo]:
        self._check_call("list_templates")
        return [info for (w_id, _), info in self._templates.items() if w_id == waba_id]

    async def create_media_handle(
        self,
        phone_number_id: str,
        file_bytes: bytes,
        file_name: str,
        mime_type: str = "image/png",
    ) -> str:
        self._check_call("create_media_handle")
        return f"handle_{uuid4().hex[:10]}"

    async def upload_media(
        self,
        phone_number_id: str,
        file_bytes: bytes,
        file_name: str,
        mime_type: str = "image/png",
    ) -> str:
        self._check_call("upload_media")
        return f"media_{uuid4().hex[:10]}"

    async def send_template_message(
        self,
        phone_number_id: str,
        to_phone: str,
        template_name: str,
        language: str,
        components: list[dict],
        duplicate_key: str,
    ) -> SendResult:
        self._check_call("send_template_message")
        if duplicate_key in self._sent_by_dupe:
            return self._sent_by_dupe[duplicate_key]

        req_id = f"req_{uuid4().hex[:12]}"
        wamid = f"wamid.{uuid4().hex[:16]}"
        result = SendResult(request_id=req_id, wamid=wamid, status="ACCEPTED")
        self._sent_by_dupe[duplicate_key] = result
        self._sent_messages.append(
            {
                "phone_number_id": phone_number_id,
                "to_phone": to_phone,
                "template_name": template_name,
                "language": language,
                "components": components,
                "duplicate_key": duplicate_key,
                "request_id": req_id,
                "wamid": wamid,
            }
        )
        return result

    async def get_message_report(self, request_id: str) -> MessageReportResult:
        self._check_call("get_message_report")
        if request_id in self._reports:
            return self._reports[request_id]
        return MessageReportResult(
            request_id=request_id,
            wamid=None,
            status="SENT",
        )

    async def create_webhook(
        self,
        phone_number_id: str,
        url: str,
        secret: str,
        name: str = "EZTRACK",
    ) -> WebhookCreateResult:
        self._check_call("create_webhook")
        wh_id = f"wh_{uuid4().hex[:10]}"
        self._webhooks[wh_id] = {
            "phone_number_id": phone_number_id,
            "url": url,
            "secret": secret,
            "name": name,
        }
        return WebhookCreateResult(webhook_id=wh_id)

    async def delete_webhook(self, webhook_id: str) -> None:
        self._check_call("delete_webhook")
        self._webhooks.pop(webhook_id, None)
