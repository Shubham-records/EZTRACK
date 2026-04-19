from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select
from typing import List, Optional
from core.database import get_async_db  # RD-01: removed unused sync get_db
from core.dependencies import get_current_gym, require_owner_or_manager
from models import Gym, TermsAndConditions, TermsAppliesTo
from schemas.terms import TermsCreate, TermsUpdate, TermsResponse

router = APIRouter()

_SAFE_TAGS = ["b", "i", "u", "p", "br", "ul", "li", "a", "strong", "em"]
_SAFE_ATTRS = {"a": ["href", "title"]}

def _sanitize_html(text: str) -> str:
    """SEC-16: Strip unsafe HTML tags on write to prevent stored XSS."""
    if not text:
        return text
    try:
        import bleach
        return bleach.clean(text, tags=_SAFE_TAGS, attributes=_SAFE_ATTRS, strip=True)
    except ImportError:
        import re
        return re.sub(r"<[^>]+>", "", text)

@router.get("", response_model=List[TermsResponse])
@router.get("/", response_model=List[TermsResponse])
async def get_terms(
    appliesTo: Optional[str] = None,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db)
):
    stmt = select(TermsAndConditions).where(
        TermsAndConditions.gymId == current_gym.id,
        TermsAndConditions.isActive == True
    )
    if appliesTo:
        # SW-4: JOIN on junction table instead of ARRAY ANY scan
        stmt = stmt.join(TermsAppliesTo,
                         TermsAppliesTo.termId == TermsAndConditions.id
                         ).where(TermsAppliesTo.applyTarget == appliesTo)

    stmt = stmt.order_by(TermsAndConditions.sortOrder.asc(), TermsAndConditions.createdAt.asc())
    res = await db.execute(stmt)
    terms = res.scalars().all()
    return terms


@router.post("", response_model=TermsResponse)
@router.post("/", response_model=TermsResponse)
async def create_term(
    data: TermsCreate,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)
):
    new_term = TermsAndConditions(
        gymId=current_gym.id,
        text=_sanitize_html(data.text),  # SEC-16
        sortOrder=data.sortOrder,
        isActive=data.isActive
    )
    db.add(new_term)
    await db.flush()  # populate new_term.id before inserting junction rows
    for target in data.appliesTo:
        db.add(TermsAppliesTo(termId=new_term.id, applyTarget=target))
    await db.commit()
    await db.refresh(new_term)
    return new_term


@router.put("/{term_id}", response_model=TermsResponse)
async def update_term(
    term_id: str,
    data: TermsUpdate,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)
):
    stmt = select(TermsAndConditions).where(
        TermsAndConditions.id == term_id,
        TermsAndConditions.gymId == current_gym.id
    )
    res = await db.execute(stmt)
    term = res.scalars().first()

    if not term:
        raise HTTPException(status_code=404, detail="Term not found")

    update_data = data.model_dump(exclude_unset=True)
    new_applies_to = update_data.pop("appliesTo", None)

    for key, value in update_data.items():
        setattr(term, key, _sanitize_html(value) if key == "text" else value)  # SEC-16

    if new_applies_to is not None:
        # Replace junction rows; cascade delete_orphan handles the old ones
        term.termsAppliesTo = [
            TermsAppliesTo(termId=term.id, applyTarget=t) for t in new_applies_to
        ]

    await db.commit()
    await db.refresh(term)
    return term


@router.delete("/{term_id}")
async def delete_term(
    term_id: str,
    current_gym: Gym = Depends(get_current_gym),
    db: AsyncSession = Depends(get_async_db),
    _rbac=Depends(require_owner_or_manager)
):
    stmt = select(TermsAndConditions).where(
        TermsAndConditions.id == term_id,
        TermsAndConditions.gymId == current_gym.id
    )
    res = await db.execute(stmt)
    term = res.scalars().first()
    
    if not term:
        raise HTTPException(status_code=404, detail="Term not found")
        
    term.isActive = False
    await db.commit()
    return {"message": "Term deleted successfully"}
