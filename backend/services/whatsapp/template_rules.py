"""Template variable mapping, Meta component building, and validation rules."""

from dataclasses import dataclass
import re
from typing import Any, Optional

# Active uses, in the order that the lists show them.
TEMPLATE_USES = (
    "ADMISSION",
    "RE_ADMISSION",
    "RENEWAL",
    "PROTEIN",
    "PLAN_BEFORE",
    "PLAN_EXPIRY",
    "PLAN_GRACE",
)
# Old uses. Old rows stay in the database, but no list shows them.
RETIRED_TEMPLATE_USES = ("TEST", "BILL", "BILL_TEXT")
CATEGORIES = ("UTILITY", "MARKETING")
HEADER_TYPES = ("NONE", "IMAGE")

ALLOWED_VARIABLES = frozenset({
    "customerName",
    "gymName",
    "receiptNumber",
    "total",
    "paidAmount",
    "balance",
    "expiryDate",
    "daysLeft",
    "gymPhone",
    "planType",
    "planPeriod",
    "date",
    "paymentMode",
    "branchName",
})

_VAR_RE = re.compile(r"\{([A-Za-z0-9_]+)\}")
_NAME_RE = re.compile(r"^[a-z0-9_]+$")
_ADJACENT_VARS_RE = re.compile(r"\}\s*\{")
_STARTS_WITH_VAR_RE = re.compile(r"^\s*\{[A-Za-z0-9_]+\}")
_ENDS_WITH_VAR_RE = re.compile(r"\{[A-Za-z0-9_]+\}\s*$")
_MARKETING_WORDS_RE = re.compile(
    r"\b(offer|discount|join now|sale|promo|free|limited time|buy now|hurry)\b",
    re.IGNORECASE,
)


@dataclass
class TemplateValidationResult:
    errors: list[str]
    warnings: list[str]
    preview: str
    variables: list[str]


def extract_variables(body: str) -> list[str]:
    """Return unique variable names in order of first appearance."""
    seen: set[str] = set()
    ordered: list[str] = []
    for name in _VAR_RE.findall(body or ""):
        if name not in seen:
            seen.add(name)
            ordered.append(name)
    return ordered


def to_numbered_body(body: str) -> tuple[str, list[str]]:
    """Replace {name} variables with {{1}}, {{2}}, ... reusing numbers for repeats."""
    mapping: dict[str, int] = {}
    ordered: list[str] = []

    def _replace(match: re.Match) -> str:
        name = match.group(1)
        if name not in mapping:
            mapping[name] = len(ordered) + 1
            ordered.append(name)
        return "{{" + str(mapping[name]) + "}}"

    numbered = _VAR_RE.sub(_replace, body or "")
    return numbered, ordered


def render_preview(body: str, samples: Optional[dict[str, Any]] = None) -> str:
    """Replace {name} placeholders with sample text for preview."""
    sample_map = samples or {}

    def _replace(match: re.Match) -> str:
        name = match.group(1)
        val = sample_map.get(name)
        if val is not None and str(val).strip():
            return str(val).strip()
        return f"[{name}]"

    return _VAR_RE.sub(_replace, body or "")


def clean_param_value(value: Any) -> str:
    """Clean one parameter value for a template send."""
    if value is None:
        return "-"
    cleaned = re.sub(r"[\r\n\t ]+", " ", str(value)).strip()
    return cleaned if cleaned else "-"


def validate_template(
    body: str,
    samples: Optional[dict[str, Any]] = None,
    *,
    category: str = "UTILITY",
    name: Optional[str] = None,
    header_type: str = "NONE",
) -> TemplateValidationResult:
    """Validate a template body, name, variables, and samples against plan 4.2."""
    errors: list[str] = []
    warnings: list[str] = []
    text = body or ""
    trimmed = text.strip()
    sample_map = samples if isinstance(samples, dict) else {}

    if name is not None and not _NAME_RE.fullmatch(name):
        errors.append("Template name can use only a-z, 0-9, and _.")

    if category not in CATEGORIES:
        errors.append("Category must be UTILITY or MARKETING.")

    if header_type not in HEADER_TYPES:
        errors.append("Header type must be NONE or IMAGE.")

    if not trimmed:
        errors.append("Template text cannot be empty.")

    if len(text) > 1024:
        errors.append("Template text must be 1024 characters or fewer.")

    # Detect stray braces outside valid {name} tokens.
    without_vars = _VAR_RE.sub("", text)
    if "{" in without_vars or "}" in without_vars:
        errors.append("Use {name} for variables. Single or nested braces are not allowed.")

    if trimmed and not _VAR_RE.sub("", trimmed).strip():
        errors.append("Template text cannot contain only variables.")

    if trimmed and _STARTS_WITH_VAR_RE.search(trimmed):
        errors.append("Template text cannot start with a variable.")

    if trimmed and _ENDS_WITH_VAR_RE.search(trimmed):
        errors.append("Template text cannot end with a variable.")

    if _ADJACENT_VARS_RE.search(text):
        errors.append("Two variables cannot be next to each other.")

    variables = extract_variables(text)
    for var in variables:
        if var not in ALLOWED_VARIABLES:
            errors.append(f"Variable '{var}' is not in the allowed list.")
        sample_val = sample_map.get(var)
        if sample_val is None or not str(sample_val).strip():
            errors.append(f"Variable '{var}' needs a sample value.")

    if category == "UTILITY" and _MARKETING_WORDS_RE.search(text):
        warnings.append(
            "Words like offer, discount, or join now can make Meta mark this as MARKETING."
        )

    preview = render_preview(text, sample_map)
    return TemplateValidationResult(
        errors=errors,
        warnings=warnings,
        preview=preview,
        variables=variables,
    )


def build_meta_components(
    body: str,
    samples: dict[str, Any],
    header_type: str = "NONE",
    header_handle: Optional[str] = None,
) -> list[dict]:
    """Build Meta template submission components."""
    components: list[dict] = []
    if header_type == "IMAGE":
        header_comp: dict[str, Any] = {"type": "HEADER", "format": "IMAGE"}
        if header_handle:
            header_comp["example"] = {"header_handle": [header_handle]}
        components.append(header_comp)

    numbered_body, ordered_vars = to_numbered_body(body)
    body_comp: dict[str, Any] = {
        "type": "BODY",
        "text": numbered_body,
    }
    if ordered_vars:
        body_comp["example"] = {
            "body_text": [[clean_param_value(samples.get(var)) for var in ordered_vars]]
        }
    components.append(body_comp)
    return components


def build_send_components(
    ordered_vars: list[str],
    params: dict[str, Any],
    media_id: Optional[str] = None,
) -> list[dict]:
    """Build Meta runtime send components with cleaned parameter values."""
    components: list[dict] = []
    if media_id:
        components.append(
            {
                "type": "header",
                "parameters": [
                    {
                        "type": "image",
                        "image": {"id": media_id},
                    }
                ],
            }
        )
    if ordered_vars:
        components.append(
            {
                "type": "body",
                "parameters": [
                    {"type": "text", "text": clean_param_value(params.get(var))}
                    for var in ordered_vars
                ],
            }
        )
    return components
