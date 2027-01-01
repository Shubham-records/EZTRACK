"""Unit tests for WhatsApp rules, crypto, phone parsing, and Fast2SmsProvider."""

import json
import pytest
import httpx
from decimal import Decimal

import core.aadhaar_crypto as aadhaar_crypto
from core.config import settings
from core.secret_crypto import SecretDecryptionError, decrypt_secret, encrypt_secret
from services.whatsapp.fake import FakeProvider
from services.whatsapp.fast2sms import Fast2SmsProvider
from services.whatsapp.provider import ProviderError, ProviderErrorKind, get_provider
from services.whatsapp.sample_image import create_sample_bill_png
from services.whatsapp.service import mask_phone, normalize_indian_phone
from services.whatsapp.template_rules import (
    build_meta_components,
    build_send_components,
    clean_param_value,
    to_numbered_body,
    validate_template,
)


def test_secret_crypto_round_trip_and_key_rotation(monkeypatch):
    key1 = "1111111111111111111111111111111111111111111111111111111111111111"
    key2 = "2222222222222222222222222222222222222222222222222222222222222222"

    monkeypatch.setattr(settings, "ENCRYPTION_KEY", key1)
    monkeypatch.setattr(settings, "ENCRYPTION_KEY_PREVIOUS", None)
    monkeypatch.setattr(aadhaar_crypto, "_FERNET_INSTANCE", None)
    monkeypatch.setattr(aadhaar_crypto, "_FERNET_PREVIOUS_INSTANCE", None)

    secret = "f2s_live_super_secret_9876"
    encrypted = encrypt_secret(secret)
    assert secret not in encrypted
    assert ":" in encrypted
    assert decrypt_secret(encrypted) == secret

    # Rotate key: key2 is current, key1 is previous.
    monkeypatch.setattr(settings, "ENCRYPTION_KEY", key2)
    monkeypatch.setattr(settings, "ENCRYPTION_KEY_PREVIOUS", key1)
    monkeypatch.setattr(aadhaar_crypto, "_FERNET_INSTANCE", None)
    monkeypatch.setattr(aadhaar_crypto, "_FERNET_PREVIOUS_INSTANCE", None)

    assert decrypt_secret(encrypted) == secret

    # Drop previous key: decryption must fail with SecretDecryptionError.
    monkeypatch.setattr(settings, "ENCRYPTION_KEY_PREVIOUS", None)
    monkeypatch.setattr(aadhaar_crypto, "_FERNET_PREVIOUS_INSTANCE", None)

    with pytest.raises(SecretDecryptionError) as exc_info:
        decrypt_secret(encrypted)
    assert secret not in str(exc_info.value)


def test_phone_normalization_and_masking():
    assert normalize_indian_phone("9876543210") == "+919876543210"
    assert normalize_indian_phone("9123456789") == "+919123456789"
    assert normalize_indian_phone("919876543210") == "+919876543210"
    assert normalize_indian_phone("+91 98765-43210") == "+919876543210"
    assert normalize_indian_phone("6000000001") == "+916000000001"

    for bad in ("", "5876543210", "09876543210", "12345", "+14155551234", "910123456789"):
        with pytest.raises(ValueError):
            normalize_indian_phone(bad)

    assert mask_phone("+919876543210") == "********3210"
    assert mask_phone("9876543210") == "******3210"


def test_template_checks_and_components():
    # Repeated variable uses the same number.
    numbered, ordered = to_numbered_body("Hi {customerName}, call {gymPhone}. Bye {customerName}.")
    assert numbered == "Hi {{1}}, call {{2}}. Bye {{1}}."
    assert ordered == ["customerName", "gymPhone"]

    # Valid template with marketing word warning under UTILITY.
    res_warn = validate_template(
        "Hi {customerName}, get a special offer at {gymName}.",
        {"customerName": "Ana", "gymName": "Core Gym"},
        category="UTILITY",
        name="ez_admission_v1",
    )
    assert not res_warn.errors
    assert res_warn.warnings
    assert res_warn.preview == "Hi Ana, get a special offer at Core Gym."

    # Invalid cases from plan 4.2.
    assert validate_template("{customerName} hello.", {"customerName": "Ana"}).errors
    assert validate_template("Hello {customerName}", {"customerName": "Ana"}).errors
    assert validate_template("Hi {customerName}{gymName}.", {"customerName": "A", "gymName": "B"}).errors
    assert validate_template("Hi {customerName} {gymName}.", {"customerName": "A", "gymName": "B"}).errors
    assert validate_template("{customerName}", {"customerName": "A"}).errors
    assert validate_template("Hi {unknownVar}.", {"unknownVar": "x"}).errors
    assert validate_template("Hi {customerName}.", {}).errors
    assert validate_template("Hi " + ("x" * 1025) + ".", {}).errors
    assert validate_template("Hi there.", {}, name="Bad-Name").errors
    assert validate_template("Hi {{1}}.", {}).errors

    # Clean param values and build Meta components.
    assert clean_param_value("  hello\n\tworld   ") == "hello world"
    assert clean_param_value("   ") == "-"
    assert clean_param_value(None) == "-"

    meta_comps = build_meta_components(
        "Hi {customerName}, bill {receiptNumber}.",
        {"customerName": "Rahul\nSharma", "receiptNumber": "EZT-1"},
        header_type="IMAGE",
        header_handle="h_123",
    )
    assert meta_comps[0] == {
        "type": "HEADER",
        "format": "IMAGE",
        "example": {"header_handle": ["h_123"]},
    }
    assert meta_comps[1] == {
        "type": "BODY",
        "text": "Hi {{1}}, bill {{2}}.",
        "example": {"body_text": [["Rahul Sharma", "EZT-1"]]},
    }

    send_comps = build_send_components(
        ["customerName", "receiptNumber"],
        {"customerName": "  ", "receiptNumber": "EZT\t9"},
        media_id="media_77",
    )
    assert send_comps == [
        {"type": "header", "parameters": [{"type": "image", "image": {"id": "media_77"}}]},
        {
            "type": "body",
            "parameters": [
                {"type": "text", "text": "-"},
                {"type": "text", "text": "EZT 9"},
            ],
        },
    ]


def test_sample_image_creates_png():
    data = create_sample_bill_png()
    assert data.startswith(b"\x89PNG\r\n\x1a\n")
    assert len(data) > 200


def test_get_provider_is_always_fake_under_pytest(monkeypatch):
    monkeypatch.setattr(settings, "WHATSAPP_PROVIDER_MODE", "real")
    monkeypatch.setenv("RENDER", "true")
    provider = get_provider("FAST2SMS", "good_key_1234")
    assert isinstance(provider, FakeProvider)


async def test_fast2sms_mock_transport_calls_and_headers():
    seen: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(
            {
                "method": request.method,
                "path": request.url.path,
                "query": request.url.query.decode(),
                "headers": dict(request.headers),
                "body": json.loads(request.content.decode()) if request.content else None,
            }
        )
        if request.url.path == "/dev/wallet":
            return httpx.Response(200, json={"return": True, "wallet": "182.40"})
        if request.url.path == "/dev/dlt_manager/whatsapp":
            return httpx.Response(
                200,
                json={
                    "data": [
                        {
                            "phone_number_id": 123456,
                            "waba_id": 999888,
                            "display_phone_number": "+919876543210",
                            "verified_name": "Iron Gym",
                            "quality_rating": "GREEN",
                            "messaging_limit_tier": "TIER_1K",
                        }
                    ]
                },
            )
        if request.url.path == "/dev/whatsapp/v26.0/123456/media_handle":
            return httpx.Response(200, json={"h": "4::sample_handle"})
        if request.url.path == "/dev/whatsapp/v26.0/123456/media":
            return httpx.Response(200, json={"media_id": "mid_42"})
        if request.url.path == "/dev/whatsapp/v26.0/999888/message_templates" and request.method == "POST":
            return httpx.Response(200, json={"id": "tpl_90", "status": "PENDING"})
        if request.url.path == "/dev/whatsapp/v26.0/999888/message_templates" and request.method == "GET":
            return httpx.Response(
                200,
                json={"data": [{"id": "tpl_90", "name": "ez_admission_v1", "status": "APPROVED", "category": "UTILITY"}]},
            )
        if request.url.path == "/dev/whatsapp/v26.0/123456/messages":
            return httpx.Response(
                200,
                json={"request_id": "req_1", "messages": [{"id": "wamid.abc"}]},
            )
        if request.url.path == "/dev/whatsapp/req_1":
            return httpx.Response(
                200,
                json={"request_id": "req_1", "message_id": "wamid.abc", "status": "DELIVERED", "amount_debited": "0.25"},
            )
        if request.url.path == "/dev/webhook/v2/whatsapp":
            return httpx.Response(200, json={"id": 77})
        if request.url.path == "/dev/webhook/v2/whatsapp/77" and request.method == "DELETE":
            return httpx.Response(200, json={"return": True})
        return httpx.Response(404, json={"message": "Not found"})

    client = httpx.AsyncClient(
        base_url="https://www.fast2sms.com",
        transport=httpx.MockTransport(handler),
    )
    async with client:
        p = Fast2SmsProvider("secret_key_5678", client=client)
        bal = await p.get_balance()
        assert bal.balance == Decimal("182.40")

        nums = await p.list_numbers()
        assert nums[0].phone_number_id == "123456"
        assert nums[0].waba_id == "999888"

        handle = await p.create_media_handle("123456", b"pngdata", "bill.png")
        assert handle == "4::sample_handle"

        media_id = await p.upload_media("123456", b"pngdata", "bill.png")
        assert media_id == "mid_42"

        created = await p.create_template("999888", "ez_admission_v1", "en", "UTILITY", [])
        assert created.provider_template_id == "tpl_90"

        listed = await p.list_templates("999888")
        assert listed[0].status == "APPROVED"

        send_res = await p.send_template_message(
            "123456",
            "+919876543210",
            "ez_admission_v1",
            "en",
            [],
            duplicate_key="dupe-uuid-1",
        )
        assert send_res.request_id == "req_1"
        assert send_res.wamid == "wamid.abc"

        rep = await p.get_message_report("req_1")
        assert rep.status == "DELIVERED"
        assert rep.cost_actual == Decimal("0.25")

        wh = await p.create_webhook("123456", "https://api.example.com/wh", "wh_sec_1")
        assert wh.webhook_id == "77"
        await p.delete_webhook("77")

    send_req = next(item for item in seen if item["path"].endswith("/messages"))
    assert send_req["headers"]["authorization"] == "secret_key_5678"
    assert send_req["headers"]["x-f2s-duplicate-key"] == "dupe-uuid-1"
    assert send_req["body"]["to"] == "919876543210"

    wh_req = next(item for item in seen if item["path"] == "/dev/webhook/v2/whatsapp")
    assert wh_req["body"]["headers"] == {"X-Eztrack-Webhook-Secret": "wh_sec_1"}
    assert "@{{request_id}}" in wh_req["body"]["payload"]
    assert wh_req["body"]["payload_type"] == "SIMPLIFIED"


@pytest.mark.parametrize(
    ("status_code", "expected_kind"),
    [
        (412, ProviderErrorKind.AUTH),
        (413, ProviderErrorKind.AUTH),
        (415, ProviderErrorKind.AUTH),
        (430, ProviderErrorKind.AUTH),
        (431, ProviderErrorKind.AUTH),
        (432, ProviderErrorKind.AUTH),
        (433, ProviderErrorKind.PERMISSION),
        (416, ProviderErrorKind.BALANCE),
        (999, ProviderErrorKind.BALANCE),
        (400, ProviderErrorKind.INVALID),
    ],
)
async def test_fast2sms_error_code_mapping(status_code: int, expected_kind: str):
    def handler(_req: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={"return": False, "status_code": status_code, "message": "Problem with +919876543210"},
        )

    client = httpx.AsyncClient(
        base_url="https://www.fast2sms.com",
        transport=httpx.MockTransport(handler),
    )
    async with client:
        p = Fast2SmsProvider("secret_key_9999", client=client)
        with pytest.raises(ProviderError) as exc_info:
            await p.get_balance()
        assert exc_info.value.kind == expected_kind
        assert "9876543210" not in exc_info.value.message
        assert "secret_key_9999" not in exc_info.value.message


async def test_fast2sms_meta_timeout_5xx_and_unknown_shapes():
    # Meta error
    def meta_handler(_req: httpx.Request) -> httpx.Response:
        return httpx.Response(
            400,
            json={"error": {"code": 131026, "message": "Bad param", "error_user_msg": "Template invalid"}},
        )

    async with httpx.AsyncClient(base_url="https://www.fast2sms.com", transport=httpx.MockTransport(meta_handler)) as c:
        with pytest.raises(ProviderError) as exc:
            await Fast2SmsProvider("k", client=c).send_template_message("1", "+919876543210", "t", "en", [], "d")
        assert exc.value.kind == ProviderErrorKind.INVALID
        assert "Template invalid" in exc.value.message

    # 5xx -> TEMPORARY
    def err500(_req: httpx.Request) -> httpx.Response:
        return httpx.Response(503, text="Service unavailable")

    async with httpx.AsyncClient(base_url="https://www.fast2sms.com", transport=httpx.MockTransport(err500)) as c:
        with pytest.raises(ProviderError) as exc:
            await Fast2SmsProvider("k", client=c).get_balance()
        assert exc.value.kind == ProviderErrorKind.TEMPORARY

    # Timeout -> TEMPORARY
    def timeout_handler(_req: httpx.Request) -> httpx.Response:
        raise httpx.ReadTimeout("timed out")

    async with httpx.AsyncClient(base_url="https://www.fast2sms.com", transport=httpx.MockTransport(timeout_handler)) as c:
        with pytest.raises(ProviderError) as exc:
            await Fast2SmsProvider("k", client=c).get_balance()
        assert exc.value.kind == ProviderErrorKind.TEMPORARY

    # Unknown 200 shape -> UNKNOWN (never success)
    def weird_shape(_req: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"return": True, "unexpected": "shape"})

    async with httpx.AsyncClient(base_url="https://www.fast2sms.com", transport=httpx.MockTransport(weird_shape)) as c:
        with pytest.raises(ProviderError) as exc:
            await Fast2SmsProvider("k", client=c).get_balance()
        assert exc.value.kind == ProviderErrorKind.UNKNOWN


def _provider(handler, key="secret_key_9999"):
    return Fast2SmsProvider(key, transport=httpx.MockTransport(handler))


async def test_fast2sms_report_list_takes_the_latest_status():
    def handler(_req):
        return httpx.Response(
            200,
            json={
                "success": True,
                "data": [
                    {"request_id": "r1", "status": "accepted", "errors": None},
                    {"request_id": "wamid.x", "status": "delivered", "errors": None},
                    {"request_id": "r1", "status": "sent", "errors": None},
                ],
            },
        )

    report = await _provider(handler).get_message_report("r1")
    assert (report.status, report.wamid, report.request_id) == ("DELIVERED", "wamid.x", "r1")


async def test_fast2sms_template_list_reads_all_pages():
    def handler(request):
        after = request.url.params.get("after")
        if after is None:
            return httpx.Response(
                200,
                json={"data": [{"name": "a", "status": "APPROVED"}], "paging": {"cursors": {"after": "p2"}}},
            )
        if after == "p2":
            return httpx.Response(
                200,
                json={"data": [{"name": "b", "status": "PENDING"}], "paging": {"cursors": {"after": "p3"}}},
            )
        return httpx.Response(200, json={"data": []})

    names = [t.name for t in await _provider(handler).list_templates("w1")]
    assert names == ["a", "b"]


@pytest.mark.parametrize(
    ("http_status", "answer", "kind", "code"),
    [
        (200, {"status": "processing"}, ProviderErrorKind.TEMPORARY, "PROCESSING"),
        (422, {"return": False, "message": "Duplicate key"}, ProviderErrorKind.UNKNOWN, "422"),
        (400, {"error": {"code": 130429, "message": "Rate limit"}}, ProviderErrorKind.TEMPORARY, "130429"),
        (400, {"error": {"code": 100, "error_subcode": 2388024, "message": "x"}}, ProviderErrorKind.INVALID, "2388024"),
        (400, {"return": False, "message": "Bad key secret_key_9999"}, ProviderErrorKind.INVALID, "400"),
    ],
)
async def test_fast2sms_send_answers(http_status, answer, kind, code):
    def handler(_req):
        return httpx.Response(http_status, json=answer)

    with pytest.raises(ProviderError) as exc_info:
        await _provider(handler).send_template_message("1", "919876543210", "t", "en", [], "k1")
    err = exc_info.value
    assert (err.kind, err.code) == (kind, code if code != "400" else err.code)
    assert "secret_key_9999" not in err.message


async def test_fast2sms_delete_webhook_accepts_empty_answer():
    await _provider(lambda _req: httpx.Response(200)).delete_webhook("77")
