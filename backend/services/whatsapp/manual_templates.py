"""Texts for the manual phone share, taken from the superadmin standard templates.

The approval status of a template has no effect here. Only an automatic send
needs the approval, so no WhatsApp connection is necessary.
"""

import re
from typing import Optional
from uuid import UUID

from sqlalchemy import func
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select

from models import Branch, WhatsAppStandardTemplate

# Owner template type -> standard template use.
USE_BY_TYPE = {
    "Admission": "ADMISSION",
    "Re-Admission": "RE_ADMISSION",
    "Renewal": "RENEWAL",
    "Protein": "PROTEIN",
    "Membership Expiring": "PLAN_BEFORE",
    "Membership Expired": "PLAN_GRACE",
}

_SENTENCE_RE = re.compile(r"[^.!?\n]*\{gymPhone\}[^.!?\n]*[.!?]?")


def _fill_gym_phone(body: str, phone: Optional[str]) -> str:
    if phone:
        return body.replace("{gymPhone}", phone)

    # No phone: remove a sentence that has no other variable ("For help, call {gymPhone}.").
    def _drop(match: re.Match) -> str:
        sentence = match.group(0)
        return sentence if "{" in sentence.replace("{gymPhone}", "") else ""

    text = _SENTENCE_RE.sub(_drop, body).strip()
    # A sentence with other variables stays, so the words must stay correct.
    return (text or body).replace("{gymPhone}", "the gym")


async def get_published_texts(db: AsyncSession, gym_id: UUID) -> dict[str, str]:
    """Map template type to the newest published standard text. Uses one query.

    A type with no published standard template is not in the result.
    The gym phone is the phone of the default branch, then its WhatsApp number.
    This is the same source as the bill share in the web app.
    """
    phone = (
        select(
            func.coalesce(
                func.nullif(func.trim(Branch.phone), ""),
                func.nullif(func.trim(Branch.whatsapp), ""),
            )
        )
        .where(Branch.gymId == gym_id, Branch.isDeleted.isnot(True))
        .order_by(Branch.isDefault.desc(), Branch.createdAt.asc())
        .limit(1)
        .scalar_subquery()
    )
    rows = (
        await db.execute(
            select(
                WhatsAppStandardTemplate.use,
                WhatsAppStandardTemplate.body,
                phone.label("phone"),
            )
            .where(
                WhatsAppStandardTemplate.isPublished == True,
                WhatsAppStandardTemplate.use.in_(list(USE_BY_TYPE.values())),
            )
            .order_by(WhatsAppStandardTemplate.version.desc())
        )
    ).all()

    newest: dict[str, str] = {}
    for row in rows:
        if row.use not in newest:
            newest[row.use] = _fill_gym_phone(row.body, row.phone)
    return {t_type: newest[use] for t_type, use in USE_BY_TYPE.items() if use in newest}
