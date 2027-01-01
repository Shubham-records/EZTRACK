"""Fast2SMS WhatsApp HTTP client. Never log API keys, phones, or message text."""

import base64
from decimal import Decimal, InvalidOperation
import json
import re
from typing import Any, Optional

import httpx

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

BASE_URL = "https://www.fast2sms.com"
API_VERSION = "v26.0"
REQUEST_TIMEOUT_SECONDS = 20.0

_AUTH_CODES = frozenset({"412", "413", "415", "430", "431", "432"})
_PERMISSION_CODES = frozenset({"433"})
_BALANCE_CODES = frozenset({"416", "999"})
_META_TEMPORARY_CODES = frozenset({"4", "80007", "130429", "131016", "131056"})
_META_EXISTS_SUBCODES = frozenset({"2388023", "2388024"})
_REPORT_RANK = {"ACCEPTED": 1, "SENT": 2, "FAILED": 3, "DELIVERED": 4, "READ": 5}

_WEBHOOK_PAYLOAD_TEMPLATE = json.dumps(
    {
        "request_id": "@{{request_id}}",
        "message_id": "@{{message_id}}",
        "status": "@{{status}}",
        "status_description": "@{{status_description}}",
        "error_message": "@{{error_message}}",
        "amount_debited": "@{{amount_debited}}",
        "category": "@{{category}}",
        "phone_number_id": "@{{phone_number_id}}",
        "webhook_type": "@{{webhook_type}}",
        "timestamp": "@{{timestamp}}",
    }
)


def _clean_error_text(text: Any, secret: str = "") -> str:
    """Remove the API key and phone numbers from error text."""
    raw = str(text or "Provider error").strip()
    if secret:
        raw = raw.replace(secret, "[key]")
    cleaned = re.sub(r"\+?\d{7,15}", "[number]", raw)
    return cleaned[:300] or "Provider error"


def _to_str(value: Any) -> Optional[str]:
    if value is None:
        return None
    if isinstance(value, bool):
        return None
    text = str(value).strip()
    return text if text else None


def _to_decimal(value: Any) -> Optional[Decimal]:
    if value is None or isinstance(value, bool):
        return None
    text = str(value).strip()
    if not text:
        return None
    try:
        dec = Decimal(text)
    except (InvalidOperation, ValueError):
        return None
    return dec if dec.is_finite() else None


def _map_status_code(code_str: str, message: str) -> ProviderError:
    if code_str in _AUTH_CODES:
        return ProviderError(code_str, message, ProviderErrorKind.AUTH)
    if code_str in _PERMISSION_CODES:
        return ProviderError(code_str, message, ProviderErrorKind.PERMISSION)
    if code_str in _BALANCE_CODES:
        return ProviderError(code_str, message, ProviderErrorKind.BALANCE)
    return ProviderError(code_str, message, ProviderErrorKind.INVALID)


def _map_meta_error(error_obj: dict[str, Any], secret: str = "") -> ProviderError:
    code_str = _to_str(error_obj.get("code")) or "META_ERROR"
    msg = _clean_error_text(
        error_obj.get("error_user_msg") or error_obj.get("message") or "Provider rejected request.",
        secret,
    )
    subcode = _to_str(error_obj.get("error_subcode"))
    if subcode in _META_EXISTS_SUBCODES:
        return ProviderError(subcode, msg, ProviderErrorKind.INVALID)
    if code_str == "190":
        kind = ProviderErrorKind.AUTH
    elif code_str in ("10", "200"):
        kind = ProviderErrorKind.PERMISSION
    elif code_str in _META_TEMPORARY_CODES:
        kind = ProviderErrorKind.TEMPORARY
    else:
        kind = ProviderErrorKind.INVALID
    return ProviderError(code_str, msg, kind)


def _normalize_template_status(raw: Any) -> str:
    val = (str(raw or "").strip().upper())
    if val in ("PENDING", "IN_REVIEW", "SUBMITTED"):
        return "PENDING"
    if val in ("APPROVED", "ACTIVE"):
        return "APPROVED"
    if val == "REJECTED":
        return "REJECTED"
    if val == "PAUSED":
        return "PAUSED"
    if val == "DISABLED":
        return "DISABLED"
    return "PENDING"


def _normalize_report_status(raw: Any) -> str:
    val = (str(raw or "").strip().upper())
    if val in ("ACCEPTED", "QUEUED", "PENDING", "SUBMITTED"):
        return "ACCEPTED"
    if val == "SENT":
        return "SENT"
    if val == "DELIVERED":
        return "DELIVERED"
    if val == "READ":
        return "READ"
    if val in ("FAILED", "UNDELIVERED", "ERROR"):
        return "FAILED"
    return "UNKNOWN"


class Fast2SmsProvider(WhatsAppProvider):
    """Fast2SMS WhatsApp API v26.0 adapter using httpx.AsyncClient."""

    def __init__(
        self,
        api_key: str,
        client: Optional[httpx.AsyncClient] = None,
        transport: Optional[httpx.AsyncBaseTransport] = None,
    ):
        self.api_key = (api_key or "").strip()
        self._external_client = client
        self._transport = transport

    def _headers(self, extra: Optional[dict[str, str]] = None) -> dict[str, str]:
        headers = {"authorization": self.api_key}
        if extra:
            headers.update(extra)
        return headers

    async def _request(
        self,
        method: str,
        path: str,
        *,
        json_body: Optional[dict[str, Any]] = None,
        params: Optional[dict[str, Any]] = None,
        extra_headers: Optional[dict[str, str]] = None,
    ) -> dict[str, Any]:
        headers = self._headers(extra_headers)
        try:
            if self._external_client is not None:
                req_url = path if str(self._external_client.base_url) else f"{BASE_URL}{path}"
                response = await self._external_client.request(
                    method,
                    req_url,
                    json=json_body,
                    params=params,
                    headers=headers,
                    timeout=REQUEST_TIMEOUT_SECONDS,
                )
            else:
                async with httpx.AsyncClient(
                    base_url=BASE_URL,
                    timeout=REQUEST_TIMEOUT_SECONDS,
                    transport=self._transport,
                ) as client:
                    response = await client.request(
                        method,
                        path,
                        json=json_body,
                        params=params,
                        headers=headers,
                    )
        except httpx.TimeoutException as exc:
            raise ProviderError(
                "TIMEOUT",
                "Provider timed out. Try again.",
                ProviderErrorKind.TEMPORARY,
            ) from exc
        except httpx.RequestError as exc:
            raise ProviderError(
                "NETWORK_ERROR",
                "Could not reach provider. Try again.",
                ProviderErrorKind.TEMPORARY,
            ) from exc

        if response.status_code >= 500:
            raise ProviderError(
                str(response.status_code),
                "Provider server error. Try again.",
                ProviderErrorKind.TEMPORARY,
            )

        # The duplicate key was used for a different request. The first one can be sent.
        if response.status_code == 422 and "X-F2S-Duplicate-Key" in headers:
            raise ProviderError("422", "Send result is not known.", ProviderErrorKind.UNKNOWN)

        try:
            data = response.json()
        except ValueError as exc:
            if method == "DELETE" and 200 <= response.status_code < 300:
                return {}
            if response.status_code == 429:
                raise ProviderError("429", "Too many requests to provider.", ProviderErrorKind.TEMPORARY) from exc
            if response.status_code == 401:
                raise ProviderError("401", "Invalid API key.", ProviderErrorKind.AUTH) from exc
            if response.status_code == 403:
                raise ProviderError("403", "Missing API key permission.", ProviderErrorKind.PERMISSION) from exc
            raise ProviderError(
                "UNKNOWN_RESPONSE",
                "Unexpected answer from provider.",
                ProviderErrorKind.UNKNOWN,
            ) from exc

        if not isinstance(data, dict):
            raise ProviderError(
                "UNKNOWN_RESPONSE",
                "Unexpected answer from provider.",
                ProviderErrorKind.UNKNOWN,
            )

        # Meta-style error object
        if isinstance(data.get("error"), dict):
            raise _map_meta_error(data["error"], self.api_key)

        # Fast2SMS status_code error
        f2s_code = _to_str(data.get("status_code"))
        if f2s_code and (data.get("return") is False or f2s_code in _AUTH_CODES | _PERMISSION_CODES | _BALANCE_CODES):
            msg = _clean_error_text(data.get("message") or "Provider rejected request.", self.api_key)
            raise _map_status_code(f2s_code, msg)

        if data.get("return") is False:
            msg = _clean_error_text(data.get("message") or "Provider rejected request.", self.api_key)
            raise ProviderError(f2s_code or "FAILED", msg, ProviderErrorKind.INVALID)

        if response.status_code == 429:
            raise ProviderError("429", "Too many requests to provider.", ProviderErrorKind.TEMPORARY)
        if response.status_code == 401:
            raise ProviderError("401", "Invalid API key.", ProviderErrorKind.AUTH)
        if response.status_code == 403:
            raise ProviderError("403", "Missing API key permission.", ProviderErrorKind.PERMISSION)
        if response.status_code >= 400:
            msg = _clean_error_text(
                data.get("message") or f"Provider error ({response.status_code}).", self.api_key
            )
            raise ProviderError(str(response.status_code), msg, ProviderErrorKind.INVALID)

        return data

    async def get_balance(self) -> BalanceResult:
        data = await self._request("POST", "/dev/wallet")
        raw_bal = data.get("wallet")
        if raw_bal is None:
            raw_bal = data.get("balance")
        if raw_bal is None and isinstance(data.get("data"), dict):
            raw_bal = data["data"].get("wallet") or data["data"].get("balance")
        balance = _to_decimal(raw_bal)
        if balance is None:
            raise ProviderError(
                "UNKNOWN_RESPONSE",
                "Unexpected balance answer from provider.",
                ProviderErrorKind.UNKNOWN,
            )
        return BalanceResult(balance=balance, currency="INR")

    async def list_numbers(self) -> list[PhoneNumberInfo]:
        data = await self._request("GET", "/dev/dlt_manager/whatsapp", params={"type": "number"})
        items = data.get("data")
        if items is None:
            items = data.get("numbers")
        if items is None:
            items = data.get("result")
        if not isinstance(items, list):
            raise ProviderError(
                "UNKNOWN_RESPONSE",
                "Unexpected number list from provider.",
                ProviderErrorKind.UNKNOWN,
            )

        numbers: list[PhoneNumberInfo] = []
        for item in items:
            if not isinstance(item, dict):
                continue
            phone_number_id = _to_str(item.get("phone_number_id") or item.get("id"))
            waba_id = _to_str(item.get("waba_id") or item.get("whatsapp_business_account_id"))
            if not phone_number_id or not waba_id:
                raise ProviderError(
                    "UNKNOWN_RESPONSE",
                    "Missing phone number ID or WABA ID from provider.",
                    ProviderErrorKind.UNKNOWN,
                )
            numbers.append(
                PhoneNumberInfo(
                    phone_number_id=phone_number_id,
                    waba_id=waba_id,
                    display_number=_to_str(
                        item.get("display_phone_number") or item.get("display_number") or item.get("number")
                    ),
                    display_name=_to_str(
                        item.get("verified_name") or item.get("display_name") or item.get("name")
                    ),
                    quality_rating=_to_str(item.get("quality_rating")),
                    messaging_limit=_to_str(
                        item.get("messaging_limit_tier") or item.get("messaging_limit")
                    ),
                )
            )
        return numbers

    async def create_template(
        self,
        waba_id: str,
        name: str,
        language: str,
        category: str,
        components: list[dict],
    ) -> TemplateInfo:
        path = f"/dev/whatsapp/{API_VERSION}/{waba_id}/message_templates"
        body = {
            "name": name,
            "language": language,
            "category": category,
            "components": components,
        }
        data = await self._request("POST", path, json_body=body)
        inner = data.get("data") if isinstance(data.get("data"), dict) else data
        tpl_id = _to_str(inner.get("id") or inner.get("template_id") or data.get("id"))
        raw_status = inner.get("status") or data.get("status")
        if not tpl_id and raw_status is None:
            raise ProviderError(
                "UNKNOWN_RESPONSE",
                "Unexpected template create answer from provider.",
                ProviderErrorKind.UNKNOWN,
            )
        return TemplateInfo(
            provider_template_id=tpl_id,
            name=name,
            status=_normalize_template_status(raw_status or "PENDING"),
            category=_to_str(inner.get("category")) or category,
            reject_reason=_to_str(inner.get("rejected_reason") or inner.get("reject_reason")),
        )

    async def list_templates(self, waba_id: str) -> list[TemplateInfo]:
        path = f"/dev/whatsapp/{API_VERSION}/{waba_id}/message_templates"
        results: list[TemplateInfo] = []
        after: Optional[str] = None
        # Read all pages. A missing page would show templates as MISSING.
        for _ in range(20):
            params: dict[str, Any] = {"limit": 100}
            if after:
                params["after"] = after
            data = await self._request("GET", path, params=params)
            items = data.get("data")
            if items is None:
                items = data.get("templates")
            if not isinstance(items, list):
                raise ProviderError(
                    "UNKNOWN_RESPONSE",
                    "Unexpected template list from provider.",
                    ProviderErrorKind.UNKNOWN,
                )

            for item in items:
                if not isinstance(item, dict):
                    continue
                name = _to_str(item.get("name"))
                if not name:
                    continue
                results.append(
                    TemplateInfo(
                        provider_template_id=_to_str(item.get("id") or item.get("template_id")),
                        name=name,
                        status=_normalize_template_status(item.get("status")),
                        category=_to_str(item.get("category")),
                        reject_reason=_to_str(
                            item.get("rejected_reason") or item.get("reject_reason") or item.get("reason")
                        ),
                    )
                )

            paging = data.get("paging")
            cursors = paging.get("cursors") if isinstance(paging, dict) else None
            next_after = _to_str(cursors.get("after")) if isinstance(cursors, dict) else None
            if not items or not next_after or next_after == after:
                break
            after = next_after
        return results

    async def create_media_handle(
        self,
        phone_number_id: str,
        file_bytes: bytes,
        file_name: str,
        mime_type: str = "image/png",
    ) -> str:
        path = f"/dev/whatsapp/{API_VERSION}/{phone_number_id}/media_handle"
        encoded = base64.b64encode(file_bytes).decode("ascii")
        data = await self._request(
            "POST",
            path,
            json_body={
                "messaging_product": "whatsapp",
                "file": encoded,
                "file_name": file_name,
            },
        )
        inner = data.get("data") if isinstance(data.get("data"), dict) else data
        handle = _to_str(inner.get("h") or data.get("h"))
        if not handle:
            raise ProviderError(
                "UNKNOWN_RESPONSE",
                "Missing media handle in provider answer.",
                ProviderErrorKind.UNKNOWN,
            )
        return handle

    async def upload_media(
        self,
        phone_number_id: str,
        file_bytes: bytes,
        file_name: str,
        mime_type: str = "image/png",
    ) -> str:
        path = f"/dev/whatsapp/{API_VERSION}/{phone_number_id}/media"
        encoded = base64.b64encode(file_bytes).decode("ascii")
        data = await self._request(
            "POST",
            path,
            json_body={
                "messaging_product": "whatsapp",
                "file": encoded,
                "file_name": file_name,
            },
        )
        inner = data.get("data") if isinstance(data.get("data"), dict) else data
        media_id = _to_str(inner.get("id") or inner.get("media_id") or data.get("id") or data.get("media_id"))
        if not media_id:
            raise ProviderError(
                "UNKNOWN_RESPONSE",
                "Missing media ID in provider answer.",
                ProviderErrorKind.UNKNOWN,
            )
        return media_id

    async def send_template_message(
        self,
        phone_number_id: str,
        to_phone: str,
        template_name: str,
        language: str,
        components: list[dict],
        duplicate_key: str,
    ) -> SendResult:
        path = f"/dev/whatsapp/{API_VERSION}/{phone_number_id}/messages"
        payload = {
            "messaging_product": "whatsapp",
            "recipient_type": "individual",
            "to": to_phone.lstrip("+"),
            "type": "template",
            "template": {
                "name": template_name,
                "language": {"code": language},
                "components": components,
            },
        }
        data = await self._request(
            "POST",
            path,
            json_body=payload,
            extra_headers={"X-F2S-Duplicate-Key": duplicate_key},
        )
        inner = data.get("data") if isinstance(data.get("data"), dict) else data
        request_id = _to_str(inner.get("request_id") or data.get("request_id"))
        wamid = _to_str(inner.get("wamid") or inner.get("message_id"))
        messages = inner.get("messages") or data.get("messages")
        if not wamid and isinstance(messages, list) and messages and isinstance(messages[0], dict):
            wamid = _to_str(messages[0].get("id"))
        if not request_id and not wamid:
            if _to_str(data.get("status")) == "processing":
                # The first request with this key still runs. Ask again later.
                raise ProviderError("PROCESSING", "Send is in progress.", ProviderErrorKind.TEMPORARY)
            raise ProviderError(
                "UNKNOWN_RESPONSE",
                "Missing message ID in provider send answer.",
                ProviderErrorKind.UNKNOWN,
            )
        return SendResult(request_id=request_id, wamid=wamid, status="ACCEPTED")

    async def get_message_report(self, request_id: str) -> MessageReportResult:
        data = await self._request("GET", f"/dev/whatsapp/{request_id}")
        # The report has a list with one row for each status.
        raw_rows = data.get("data")
        if isinstance(raw_rows, dict):
            raw_rows = [raw_rows]
        elif not isinstance(raw_rows, list):
            raw_rows = [data]
        rows = [
            (_normalize_report_status(row.get("status")), row)
            for row in raw_rows
            if isinstance(row, dict)
        ]
        rows = [pair for pair in rows if pair[0] in _REPORT_RANK]
        if not rows:
            raise ProviderError(
                "UNKNOWN_RESPONSE",
                "Missing status in provider report.",
                ProviderErrorKind.UNKNOWN,
            )
        status, row = max(rows, key=lambda pair: _REPORT_RANK[pair[0]])

        # In some answers "request_id" holds the wamid.
        wamid = _to_str(row.get("message_id") or row.get("wamid"))
        if not wamid and str(row.get("request_id") or "").startswith("wamid."):
            wamid = _to_str(row.get("request_id"))

        error_code = _to_str(row.get("error_code"))
        error_text = row.get("error_message")
        errors = row.get("errors")
        if isinstance(errors, list) and errors and isinstance(errors[0], dict):
            error_code = error_code or _to_str(errors[0].get("code"))
            error_text = error_text or errors[0].get("title") or errors[0].get("message")
        elif isinstance(errors, str):
            error_text = error_text or errors

        return MessageReportResult(
            request_id=request_id,
            wamid=wamid,
            status=status,
            error_code=error_code,
            error_message=_clean_error_text(error_text, self.api_key) if error_text else None,
            cost_actual=_to_decimal(row.get("amount_debited") or row.get("cost")),
        )

    async def create_webhook(
        self,
        phone_number_id: str,
        url: str,
        secret: str,
        name: str = "EZTRACK",
    ) -> WebhookCreateResult:
        body = {
            "name": name,
            "template": "custom",
            "event": "all",
            "identity_id": phone_number_id,
            "method": "POST",
            "url": url,
            "content_type": "application/json",
            "payload_transform": "standard",
            "payload_type": "SIMPLIFIED",
            "status": "active",
            "headers": {"X-Eztrack-Webhook-Secret": secret},
            "payload": _WEBHOOK_PAYLOAD_TEMPLATE,
        }
        try:
            data = await self._request("POST", "/dev/webhook/v2/whatsapp", json_body=body)
        except ProviderError as err:
            err.message = err.message.replace(secret, "[secret]")
            err.args = (err.message,)
            raise
        inner = data.get("data") if isinstance(data.get("data"), dict) else data
        webhook_id = _to_str(inner.get("id") or inner.get("webhook_id") or data.get("id") or data.get("webhook_id"))
        if not webhook_id:
            raise ProviderError(
                "UNKNOWN_RESPONSE",
                "Missing webhook ID in provider answer.",
                ProviderErrorKind.UNKNOWN,
            )
        return WebhookCreateResult(webhook_id=webhook_id)

    async def delete_webhook(self, webhook_id: str) -> None:
        await self._request("DELETE", f"/dev/webhook/v2/whatsapp/{webhook_id}")
