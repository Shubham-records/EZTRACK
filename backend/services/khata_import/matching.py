"""Customer matching, duplicate checks, balance verification, and preview builder."""

from decimal import Decimal
import hashlib
import re
from typing import Any, Optional
from uuid import UUID, uuid4

from sqlalchemy import or_
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select

from models import KhataCustomer, KhataEntry, KhataSale, MigrationJob, ProteinStock
from schemas.khata import normalize_khata_name
from .templates import VALID_STEPS

_ZERO = Decimal("0.00")
_TWO_PLACES = Decimal("0.01")


def normalize_name(name: Optional[str]) -> str:
    """Trim, collapse spaces, and lowercase a customer or product name."""
    return normalize_khata_name(name)


def _q2(val: Decimal) -> Decimal:
    return val.quantize(_TWO_PLACES)


def _money_str(val: Decimal) -> str:
    return str(_q2(val))


def build_customer_source_key(name: Optional[str], phone: Optional[str]) -> str:
    """Build deterministic sourceKey for an imported KhataCustomer."""
    if phone:
        return f"cust:phone:{phone}"
    norm = normalize_name(name)
    if len(norm) > 120:
        norm = hashlib.sha256(norm.encode("utf-8")).hexdigest()[:24]
    return f"cust:name:{norm}"


def build_entry_source_key(
    row_cust_key: str,
    entry_date: str,
    entry_type: str,
    amount_str: str,
    occurrence: int,
) -> str:
    """Build deterministic sourceKey for a KhataEntry including day occurrence."""
    ck = row_cust_key
    if len(ck) > 80:
        ck = hashlib.sha256(ck.encode("utf-8")).hexdigest()[:24]
    return f"entry:{ck}:{entry_date}:{entry_type}:{amount_str}:{occurrence}"


def build_sale_source_key(bill: dict[str, Any], occ_counts: dict[tuple, int]) -> str:
    """Build deterministic sourceKey for a KhataSale using bill number, date, total, and occurrence."""
    bill_no = (bill.get("billNumber") or "").strip()
    sale_date = bill.get("saleDate") or ""
    total_str = bill.get("total") or "0.00"
    if bill_no:
        bno_key = bill_no if len(bill_no) <= 80 else hashlib.sha256(bill_no.encode("utf-8")).hexdigest()[:24]
        sig = ("inv", bno_key, sale_date, total_str)
        occ_counts[sig] = occ_counts.get(sig, 0) + 1
        return f"sale:inv:{bno_key}:{sale_date}:{total_str}:{occ_counts[sig]}"
    orig_phone = bill["origPhone"] if "origPhone" in bill else bill.get("phone")
    orig_name = bill["origCustomerName"] if "origCustomerName" in bill else bill.get("customerName")
    ck = orig_phone or normalize_name(orig_name)
    if len(ck) > 80:
        ck = hashlib.sha256(ck.encode("utf-8")).hexdigest()[:24]
    sig = ("row", ck, sale_date, total_str)
    occ_counts[sig] = occ_counts.get(sig, 0) + 1
    return f"sale:row:{ck}:{sale_date}:{total_str}:{occ_counts[sig]}"


class _CustomerRegistry:
    """In-memory index of existing DB customers and virtual new customers for a job."""

    def __init__(self, active_db_customers: list[KhataCustomer]):
        self.entries: list[dict[str, Any]] = []
        self.by_key: dict[str, dict[str, Any]] = {}
        self.by_phone: dict[str, list[dict[str, Any]]] = {}
        self.by_name: dict[str, list[dict[str, Any]]] = {}
        self.by_db_id: dict[str, dict[str, Any]] = {}
        self.by_source_key: dict[str, dict[str, Any]] = {}
        self.new_choice_cache: dict[tuple, dict[str, Any]] = {}
        # Names that the files give for each phone. A row with no name uses this.
        self.file_names_by_phone: dict[str, set[str]] = {}
        self._new_seq = 0

        for c in active_db_customers:
            entry = {
                "key": f"db:{c.id}",
                "db_id": c.id,
                "resolved_id": c.id,
                "name": c.name,
                "norm_name": normalize_name(c.name),
                "phone": c.phone,
                "source_key": c.sourceKey,
            }
            self._index(entry)

    def _index(self, entry: dict[str, Any]) -> None:
        self.entries.append(entry)
        self.by_key[entry["key"]] = entry
        if entry["phone"]:
            self.by_phone.setdefault(entry["phone"], []).append(entry)
        if entry["norm_name"]:
            self.by_name.setdefault(entry["norm_name"], []).append(entry)
        if entry["db_id"] is not None:
            self.by_db_id[str(entry["db_id"])] = entry
        if entry["source_key"]:
            self.by_source_key[entry["source_key"]] = entry

    def exact_match(
        self, phone: Optional[str], norm_name: str
    ) -> Optional[dict[str, Any]]:
        """Return the by_phone entry with the same normalized name, else None."""
        if not phone or not norm_name:
            return None
        for entry in self.by_phone.get(phone) or []:
            if entry["norm_name"] == norm_name:
                return entry
        return None

    @staticmethod
    def _phone_conflict_error(phone_entries: list[dict[str, Any]]) -> str:
        """Build the conflict question for entries that share a phone number."""
        names = ", ".join(entry["name"] or "No name" for entry in phone_entries)
        return f"This number is saved for {names}. Choose the same person or a new customer."

    def _phone_name_conflict(
        self, phone_entries: list[dict[str, Any]], name_cands: list[dict[str, Any]]
    ) -> dict[str, Any]:
        """Build a conflict response from phone entries and name candidates."""
        candidates: list[dict[str, Any]] = []
        seen_keys: set[str] = set()
        for entry in [*phone_entries, *name_cands]:
            key = entry["key"]
            if key not in seen_keys:
                seen_keys.add(key)
                candidates.append(_short_cust(entry))
        return {
            "status": "conflict",
            "phoneCustomer": _short_cust(phone_entries[0]),
            "nameCustomer": _short_cust(name_cands[0]) if name_cands else None,
            "candidates": candidates,
            "error": self._phone_conflict_error(phone_entries),
        }

    def add_virtual(
        self, name: str, phone: Optional[str], key: Optional[str] = None
    ) -> dict[str, Any]:
        self._new_seq += 1
        v_key = key or f"new:{self._new_seq}"
        if v_key in self.by_key:
            v_key = f"{v_key}:{self._new_seq}"
        entry = {
            "key": v_key,
            "db_id": None,
            "resolved_id": uuid4(),
            "name": name,
            "norm_name": normalize_name(name),
            "phone": phone,
            "source_key": build_customer_source_key(name, phone),
        }
        self._index(entry)
        return entry

    def _resolve_user_choice(
        self,
        raw_name: Optional[str],
        raw_phone: Optional[str],
        allow_create: bool,
        user_resolution: dict[str, Any],
        origin_key: Optional[str] = None,
        is_customers_step: bool = False,
    ) -> Optional[dict[str, Any]]:
        norm = normalize_name(raw_name)
        phone = raw_phone or None
        choice = user_resolution.get("choice")

        if choice == "walkin":
            return {"status": "walkin", "customer": None}

        if user_resolution.get("customerId"):
            cid = str(user_resolution["customerId"])
            target = self.by_db_id.get(cid)
            if target is None:
                return {"status": "error", "error": "Selected customer not found.", "candidates": []}
            return {"status": "matched", "customer": target}

        if choice == "file" or (
            user_resolution.get("customerKey") and str(user_resolution["customerKey"]).startswith("file:")
        ):
            ckey = str(user_resolution.get("customerKey") or "")
            target = self.by_key.get(ckey)
            if target is None:
                return {"status": "error", "error": "Selected file customer not found.", "candidates": []}
            return {"status": "matched", "customer": target}

        if choice == "new":
            target_name = (user_resolution.get("name") or raw_name or phone or "").strip()
            target_phone = user_resolution.get("phone") if user_resolution.get("phone") is not None else phone
            requested_phone = target_phone or None
            norm_target = normalize_name(target_name)
            # Check cache before phone removal so rows with the same choice share one customer.
            cache_sig = (norm_target, requested_phone)
            cached = self.new_choice_cache.get(cache_sig)
            if cached is not None:
                return {"status": "matched", "customer": cached}

            # The customer can exist by now, for example when the owner added it by hand.
            exact = self.exact_match(requested_phone, norm_target)
            if exact is not None and not is_customers_step:
                return {"status": "matched", "customer": exact}

            target_phone = requested_phone
            phone_dropped = False
            dropped_phone = None
            if exact is not None:
                dropped_phone = target_phone
                target_phone = None
                phone_dropped = True
            if not target_name and not target_phone:
                msg = (
                    "Customer name is required when this phone is already used."
                    if phone_dropped
                    else "Customer name or phone is required."
                )
                return {"status": "error", "error": msg, "candidates": []}
            if allow_create:
                created = self.add_virtual(target_name or target_phone or "", target_phone, key=origin_key)
                self.new_choice_cache[cache_sig] = created
                out: dict[str, Any] = {"status": "created", "customer": created}
                if phone_dropped:
                    out["warning"] = (
                        f"Customer {target_name} was saved without phone {dropped_phone} "
                        "because another customer already uses it."
                    )
                return out
            return {"status": "missing", "customer": None}

        if choice == "phone":
            if not phone:
                return {"status": "error", "error": "Row has no phone number to accept.", "candidates": []}
            exact = self.exact_match(phone, norm)
            if exact is not None:
                return {"status": "matched", "customer": exact}
            phone_entries = self.by_phone.get(phone) or []
            if len(phone_entries) == 1:
                return {"status": "matched", "customer": phone_entries[0]}
            if len(phone_entries) > 1:
                return {
                    "status": "ambiguous",
                    "candidates": [_short_cust(m) for m in phone_entries],
                    "error": "More than one customer uses this number. Choose one customer or create a new one.",
                }
            cache_sig = (norm, phone)
            cached = self.new_choice_cache.get(cache_sig)
            if cached is not None:
                return {"status": "matched", "customer": cached}
            if allow_create:
                created = self.add_virtual(raw_name or phone, phone, key=origin_key)
                self.new_choice_cache[cache_sig] = created
                return {"status": "created", "customer": created}
            return {"status": "missing", "customer": None}

        if choice == "name":
            if not norm:
                return {"status": "error", "error": "Row has no customer name.", "candidates": []}
            matches = self.by_name.get(norm, [])
            if len(matches) == 1:
                return {"status": "matched", "customer": matches[0]}
            if len(matches) > 1:
                return {
                    "status": "ambiguous",
                    "candidates": [_short_cust(m) for m in matches],
                    "error": "Multiple customers have this name. Choose one customer or create a new one.",
                }
            cache_sig = (norm, None)
            cached = self.new_choice_cache.get(cache_sig)
            if cached is not None:
                return {"status": "matched", "customer": cached}
            if allow_create:
                created = self.add_virtual(raw_name or "", None, key=origin_key)
                self.new_choice_cache[cache_sig] = created
                return {"status": "created", "customer": created}
            return {"status": "missing", "customer": None}

        return None

    def resolve(
        self,
        raw_name: Optional[str],
        raw_phone: Optional[str],
        allow_create: bool = True,
        user_resolution: Optional[dict[str, Any]] = None,
        origin_key: Optional[str] = None,
        is_customers_step: bool = False,
        cust_step_phones: Optional[set[str]] = None,
    ) -> dict[str, Any]:
        """Resolve a row's customer by user choice, phone, or unique normalized name."""
        norm = normalize_name(raw_name)
        phone = raw_phone or None

        if user_resolution:
            resolved = self._resolve_user_choice(
                raw_name,
                raw_phone,
                allow_create=allow_create or is_customers_step,
                user_resolution=user_resolution,
                origin_key=origin_key,
                is_customers_step=is_customers_step,
            )
            if resolved is not None:
                return resolved

        if not norm and not phone:
            return {"status": "empty", "customer": None}

        phone_entries = self.by_phone.get(phone, []) if phone else []
        name_matches = self.by_name.get(norm, []) if norm else []

        if phone and not norm:
            file_names = self.file_names_by_phone.get(phone) or set()
            other_names = file_names - {entry["norm_name"] for entry in phone_entries}
            if len(phone_entries) == 1 and not other_names:
                return {"status": "matched", "customer": phone_entries[0]}
            if phone_entries:
                return {
                    "status": "ambiguous",
                    "candidates": [_short_cust(m) for m in phone_entries],
                    "error": "More than one customer uses this number. Choose one customer or create a new one.",
                }
            if allow_create and not is_customers_step:
                created = self.add_virtual(phone, phone, key=origin_key)
                return {"status": "created", "customer": created}
            return {"status": "missing", "customer": None}

        # Customers step: match by phone and name together; flag name match when one side has no phone.
        if is_customers_step:
            if phone:
                exact = self.exact_match(phone, norm)
                if exact is not None:
                    return {"status": "matched", "customer": exact}
                db_no_phone = [
                    m for m in name_matches
                    if m["db_id"] is not None and m["phone"] is None
                ]
                if phone_entries:
                    return self._phone_name_conflict(phone_entries, db_no_phone)
                if db_no_phone:
                    return {
                        "status": "ambiguous",
                        "candidates": [_short_cust(m) for m in db_no_phone],
                        "error": (
                            "A customer with this name and no phone already exists. "
                            "Choose that customer or create a new one."
                        ),
                    }
                return {"status": "missing", "customer": None}

            db_matches = [m for m in name_matches if m["db_id"] is not None]
            db_no_phone = [m for m in db_matches if m["phone"] is None]
            db_with_phone = [m for m in db_matches if m["phone"] is not None]
            if len(db_matches) == 1:
                if db_matches[0]["phone"] is None:
                    if len(name_matches) > 1:
                        return {
                            "status": "ambiguous",
                            "candidates": [_short_cust(m) for m in name_matches],
                            "error": "Multiple customers have this name. Choose one customer or create a new one.",
                        }
                    return {"status": "matched", "customer": db_matches[0]}
                return {
                    "status": "ambiguous",
                    "candidates": [_short_cust(db_matches[0])],
                    "error": (
                        "A customer with this name and a phone already exists. "
                        "Choose that customer or create a new one."
                    ),
                }
            if len(db_matches) > 1:
                file_phones = cust_step_phones or set()
                if (
                    len(db_no_phone) == 1
                    and db_with_phone
                    and all(m["phone"] in file_phones for m in db_with_phone)
                ):
                    return {"status": "matched", "customer": db_no_phone[0]}
                return {
                    "status": "ambiguous",
                    "candidates": [_short_cust(m) for m in name_matches],
                    "error": "Multiple customers have this name. Choose one customer or create a new one.",
                }
            return {"status": "missing", "customer": None}

        if phone:
            exact = self.exact_match(phone, norm)
            if exact is not None:
                return {"status": "matched", "customer": exact}
            if phone_entries:
                return self._phone_name_conflict(phone_entries, name_matches)
            if name_matches:
                return {
                    "status": "conflict",
                    "phoneCustomer": {"id": None, "customerKey": None, "name": raw_name or phone, "phone": phone, "source": "new"},
                    "nameCustomer": _short_cust(name_matches[0]),
                    "candidates": [_short_cust(m) for m in name_matches],
                    "error": "Customer name belongs to a customer with a different phone.",
                }

        unique_name_match = name_matches[0] if not phone and len(name_matches) == 1 else None

        if not phone and len(name_matches) > 1:
            return {
                "status": "ambiguous",
                "candidates": [_short_cust(m) for m in name_matches],
                "error": "Multiple customers have this name. Add a phone or select the customer.",
            }

        if unique_name_match is not None:
            return {"status": "matched", "customer": unique_name_match}

        if allow_create:
            created = self.add_virtual(raw_name or phone or "", phone, key=origin_key)
            return {"status": "created", "customer": created}
        return {"status": "missing", "customer": None}


def _short_cust(entry: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": str(entry["db_id"]) if entry["db_id"] is not None else None,
        "customerKey": entry["key"],
        "name": entry["name"],
        "phone": entry["phone"],
        "source": "existing" if entry["db_id"] is not None else "file",
    }


async def build_preview(
    db: AsyncSession,
    gym_id: UUID,
    job: MigrationJob,
    include_plan: bool = False,
) -> Any:
    """Compute preview counts, conflicts, balance checks, and import readiness."""
    steps_data: dict[str, Any] = job.steps or {}

    active_customers = (
        await db.execute(
            select(KhataCustomer)
            .where(
                KhataCustomer.gymId == gym_id,
                KhataCustomer.isDeleted == False,
            )
            .order_by(KhataCustomer.createdAt.asc(), KhataCustomer.id.asc())
        )
    ).scalars().all()
    all_customer_source_keys = set(
        (
            await db.execute(
                select(KhataCustomer.sourceKey).where(
                    KhataCustomer.gymId == gym_id,
                    KhataCustomer.isDeleted == False,
                    KhataCustomer.sourceKey.isnot(None),
                )
            )
        ).scalars().all()
    )
    active_protein_names = {
        normalize_name(name)
        for name in (
            await db.execute(
                select(ProteinStock.ProductName).where(
                    ProteinStock.gymId == gym_id,
                    ProteinStock.isDeleted == False,
                    ProteinStock.ProductName.isnot(None),
                )
            )
        ).scalars().all()
        if normalize_name(name)
    }
    existing_entry_keys = set(
        (
            await db.execute(
                select(KhataEntry.sourceKey).where(
                    KhataEntry.gymId == gym_id,
                    KhataEntry.isDeleted == False,
                    KhataEntry.sourceKey.isnot(None),
                )
            )
        ).scalars().all()
    )
    imported_entry_customer_ids = {
        str(cid)
        for cid in (
            await db.execute(
                select(KhataEntry.customerId)
                .where(
                    KhataEntry.gymId == gym_id,
                    KhataEntry.isDeleted == False,
                    KhataEntry.source == "OLD_RECORD",
                )
                .distinct()
            )
        ).scalars().all()
        if cid is not None
    }
    existing_sale_keys = set(
        (
            await db.execute(
                select(KhataSale.sourceKey)
                .outerjoin(KhataCustomer, KhataCustomer.id == KhataSale.customerId)
                .where(
                    KhataSale.gymId == gym_id,
                    KhataSale.isDeleted == False,
                    KhataSale.sourceKey.isnot(None),
                    or_(
                        KhataSale.customerId.is_(None),
                        KhataCustomer.isDeleted == False,
                    ),
                )
            )
        ).scalars().all()
    )

    registry = _CustomerRegistry(active_customers)

    warnings: list[str] = []
    reasons: list[str] = []
    step_summaries: dict[str, Any] = {}
    flagged_bills: list[dict[str, Any]] = []
    customer_conflicts: list[dict[str, Any]] = []
    balance_checks: list[dict[str, Any]] = []
    row_issues: dict[str, dict[str, str]] = {s: {} for s in VALID_STEPS}

    # Plan lists for execute_import (only new rows).
    new_customers: list[dict[str, Any]] = []
    customer_phone_updates: list[dict[str, Any]] = []
    new_stock: list[dict[str, Any]] = []
    new_entries: list[dict[str, Any]] = []
    new_sales: list[dict[str, Any]] = []

    cust_file_balance: dict[str, Decimal] = {}
    cust_has_amounts = False
    cust_get_total = _ZERO
    cust_give_total = _ZERO
    tx_file_balance: dict[str, Decimal] = {}

    for step in ("customers", "transactions", "sales"):
        for r in (steps_data.get(step) or {}).get("rows") or []:
            r_name = normalize_name(r.get("customerName") if step == "sales" else r.get("name"))
            if r.get("phone") and r_name and not r.get("skipped"):
                registry.file_names_by_phone.setdefault(r["phone"], set()).add(r_name)

    for step in VALID_STEPS:
        if not steps_data.get(step):
            warnings.append(f"{step.capitalize()} step was skipped.")

    # 1. Customers step
    cust_step = steps_data.get("customers")
    if cust_step:
        c_new = c_existing = c_prob = c_skipped = 0
        c_skipped_amount = _ZERO
        cust_warnings = list(cust_step.get("warnings") or [])
        cust_rows = cust_step.get("rows") or []
        cust_has_amounts = any(
            r.get("amount") is not None and r.get("side") in ("GET", "GIVE")
            for r in cust_rows
        )
        cust_step_phones = {
            r.get("phone")
            for r in cust_rows
            if not r.get("skipped") and not r.get("problem") and r.get("phone")
        }
        seen_phone_name_in_file: dict[tuple[str, str], tuple[int, dict[str, Any]]] = {}
        seen_nameless_phone_in_file: dict[str, list[tuple[int, dict[str, Any]]]] = {}

        for row in cust_rows:
            row_idx = row.get("rowIndex")
            row_key = row.get("rowKey") or f"c-{row_idx}"

            if row.get("skipped"):
                c_skipped += 1
                if row.get("amount") is not None:
                    c_skipped_amount += _q2(Decimal(str(row["amount"])))
                continue

            if row.get("amount") is not None and row.get("side") in ("GET", "GIVE"):
                amt_val = Decimal(str(row["amount"]))
                if row["side"] == "GET":
                    cust_get_total += amt_val
                else:
                    cust_give_total += amt_val

            if row.get("problem"):
                c_prob += 1
                row_issues["customers"][row_key] = str(row["problem"])
                continue

            name = (row.get("name") or "").strip()
            phone = row.get("phone")
            norm = normalize_name(name)
            if not name:
                c_prob += 1
                row_issues["customers"][row_key] = "Missing customer name."
                continue

            user_res = row.get("userResolution")
            if (
                user_res
                and user_res.get("choice") == "new"
                and phone
                and (phone, norm) not in seen_phone_name_in_file
                and registry.exact_match(phone, norm) is not None
            ):
                user_res = None  # This customer exists by now. Do not make a second one.

            if phone:
                dup_key = (phone, norm)
                if dup_key in seen_phone_name_in_file and not user_res:
                    first_idx, first_entry = seen_phone_name_in_file[dup_key]
                    dup_msg = f"Duplicate phone number in file (first seen on row {first_idx})."
                    c_prob += 1
                    row_issues["customers"][row_key] = dup_msg
                    cand = _short_cust(first_entry)
                    customer_conflicts.append({
                        "step": "customers",
                        "rowKey": row_key,
                        "billKey": None,
                        "rowNumber": row_idx,
                        "billNumber": None,
                        "saleDate": None,
                        "name": name,
                        "customerName": name,
                        "phone": phone,
                        "reason": dup_msg,
                        "error": dup_msg,
                        "candidates": [cand],
                        "phoneCustomer": cand,
                        "nameCustomer": None,
                    })
                    continue
            else:
                if norm in seen_nameless_phone_in_file and not user_res:
                    first_entries = seen_nameless_phone_in_file[norm]
                    first_idx = first_entries[0][0]
                    dup_msg = f"Duplicate customer name without phone in file (first seen on row {first_idx})."
                    c_prob += 1
                    row_issues["customers"][row_key] = dup_msg
                    cands = [_short_cust(entry) for _, entry in first_entries]
                    customer_conflicts.append({
                        "step": "customers",
                        "rowKey": row_key,
                        "billKey": None,
                        "rowNumber": row_idx,
                        "billNumber": None,
                        "saleDate": None,
                        "name": name,
                        "customerName": name,
                        "phone": phone,
                        "reason": dup_msg,
                        "error": dup_msg,
                        "candidates": cands,
                        "phoneCustomer": None,
                        "nameCustomer": cands[0],
                    })
                    continue

            origin_key = f"file:customers:{row_key}"
            res = registry.resolve(
                name,
                phone,
                allow_create=False,
                user_resolution=user_res,
                origin_key=origin_key,
                is_customers_step=True,
                cust_step_phones=cust_step_phones,
            )
            if res["status"] in ("conflict", "ambiguous", "error"):
                c_prob += 1
                err_msg = res.get("error") or "Customer match needs choice."
                row_issues["customers"][row_key] = err_msg
                customer_conflicts.append({
                    "step": "customers",
                    "rowKey": row_key,
                    "billKey": None,
                    "rowNumber": row_idx,
                    "billNumber": None,
                    "saleDate": None,
                    "name": name,
                    "customerName": name,
                    "phone": phone,
                    "reason": err_msg,
                    "error": err_msg,
                    "candidates": res.get("candidates") or [],
                    "phoneCustomer": res.get("phoneCustomer"),
                    "nameCustomer": res.get("nameCustomer"),
                })
                continue

            if res.get("warning"):
                warnings.append(res["warning"])
                cust_warnings.append(res["warning"])

            if res["status"] == "matched":
                cust_entry = res["customer"]
                if (
                    user_res
                    and cust_entry["db_id"] is not None
                    and cust_entry["phone"] is None
                    and phone
                ):
                    if registry.exact_match(phone, cust_entry["norm_name"]) is not None:
                        warn_msg = (
                            f"Row {row_idx} ({name}): saved match without phone {phone} "
                            "because another customer already uses it."
                        )
                        warnings.append(warn_msg)
                        cust_warnings.append(warn_msg)
                    else:
                        cust_entry["phone"] = phone
                        registry.by_phone.setdefault(phone, []).append(cust_entry)
                        customer_phone_updates.append({
                            "customerId": cust_entry["db_id"],
                            "phone": phone,
                        })
                if cust_entry["db_id"] is not None:
                    c_existing += 1
            elif res["status"] == "created":
                cust_entry = res["customer"]
                new_customers.append(cust_entry)
                c_new += 1
            else:
                cust_entry = registry.add_virtual(name, phone, key=origin_key)
                new_customers.append(cust_entry)
                c_new += 1

            if phone:
                seen_phone_name_in_file.setdefault((phone, norm), (row_idx, cust_entry))
            else:
                seen_nameless_phone_in_file.setdefault(norm, []).append((row_idx, cust_entry))

            if row.get("amount") is not None and row.get("side") in ("GET", "GIVE"):
                amt = Decimal(str(row["amount"]))
                signed = amt if row["side"] == "GET" else -amt
                cust_file_balance[cust_entry["key"]] = cust_file_balance.get(cust_entry["key"], _ZERO) + signed

        if c_skipped > 0:
            skip_msg = (
                f"Customers: {c_skipped} row(s) skipped "
                f"(total amount {_money_str(c_skipped_amount)})."
            )
            warnings.append(skip_msg)
            cust_warnings.append(skip_msg)

        step_summaries["customers"] = {
            "present": True,
            "newCount": c_new,
            "existingCount": c_existing,
            "problemCount": c_prob,
            "skippedCount": c_skipped,
            "skippedAmount": _money_str(c_skipped_amount),
            "totals": cust_step.get("totals") or {},
            "warnings": cust_warnings,
        }
        if c_prob > 0:
            reasons.append(f"Customers step has {c_prob} problem(s).")
    else:
        step_summaries["customers"] = {
            "present": False,
            "newCount": 0,
            "existingCount": 0,
            "problemCount": 0,
            "skippedCount": 0,
            "skippedAmount": "0.00",
            "totals": {},
            "warnings": [],
        }

    # 2. Stock step
    stock_step = steps_data.get("stock")
    if stock_step:
        s_new = s_existing = s_prob = s_skipped = 0
        s_skipped_amount = _ZERO
        seen_stock_names: dict[str, int] = {}
        stock_warnings = list(stock_step.get("warnings") or [])
        for row in stock_step.get("rows") or []:
            row_idx = row.get("rowIndex")
            row_key = row.get("rowKey") or f"s-{row_idx}"
            if row.get("skipped"):
                s_skipped += 1
                qty_val = int(row.get("quantity") or 0)
                sale_p = Decimal(str(row.get("salePrice") or "0.00"))
                s_skipped_amount += _q2(sale_p * Decimal(qty_val))
                continue
            if row.get("problem"):
                s_prob += 1
                row_issues["stock"][row_key] = str(row["problem"])
                continue
            norm_p = normalize_name(row.get("name"))
            if not norm_p:
                s_prob += 1
                row_issues["stock"][row_key] = "Missing product name."
                continue
            if norm_p in seen_stock_names:
                s_existing += 1
                dup_msg = (
                    f"Row {row_idx} ({row.get('name')}): duplicate product name in file "
                    f"(first seen on row {seen_stock_names[norm_p]})."
                )
                if not any(f"Row {row_idx} (" in w and "duplicate product name" in w for w in stock_warnings):
                    stock_warnings.append(dup_msg)
                continue
            seen_stock_names[norm_p] = row_idx
            if norm_p in active_protein_names:
                s_existing += 1
                continue
            new_stock.append(row)
            s_new += 1

        for sw in stock_warnings:
            if "duplicate product name" in sw.lower():
                warnings.append(sw)

        if s_skipped > 0:
            skip_msg = (
                f"Stock: {s_skipped} row(s) skipped "
                f"(total amount {_money_str(s_skipped_amount)})."
            )
            warnings.append(skip_msg)
            stock_warnings.append(skip_msg)

        step_summaries["stock"] = {
            "present": True,
            "newCount": s_new,
            "existingCount": s_existing,
            "problemCount": s_prob,
            "skippedCount": s_skipped,
            "skippedAmount": _money_str(s_skipped_amount),
            "totals": stock_step.get("totals") or {},
            "warnings": stock_warnings,
        }
        if s_prob > 0:
            reasons.append(f"Stock step has {s_prob} problem(s).")
    else:
        step_summaries["stock"] = {
            "present": False,
            "newCount": 0,
            "existingCount": 0,
            "problemCount": 0,
            "skippedCount": 0,
            "skippedAmount": "0.00",
            "totals": {},
            "warnings": [],
        }

    # 3. Transactions step
    tx_step = steps_data.get("transactions")
    if tx_step:
        t_new = t_existing = t_prob = t_skipped = 0
        t_skipped_amount = _ZERO
        tx_warnings = list(tx_step.get("warnings") or [])
        occ_counts: dict[tuple, int] = {}

        for row in tx_step.get("rows") or []:
            row_idx = row.get("rowIndex")
            row_key = row.get("rowKey") or f"t-{row_idx}"
            if row.get("skipped"):
                t_skipped += 1
                t_skipped_amount += _q2(Decimal(str(row.get("amount") or "0.00")))
                continue
            if row.get("problem"):
                t_prob += 1
                row_issues["transactions"][row_key] = str(row["problem"])
                continue

            name = (row.get("name") or "").strip()
            phone = row.get("phone")
            user_res = row.get("userResolution")
            if not name and not phone and not user_res:
                t_prob += 1
                row_issues["transactions"][row_key] = "Missing customer name and phone."
                continue

            entry_date = row["date"]
            entry_type = row["side"]
            amt_str = row["amount"]

            origin_key = f"file:transactions:{row_key}"
            res = registry.resolve(
                name,
                phone,
                allow_create=True,
                user_resolution=user_res,
                origin_key=origin_key,
            )

            # Match ambiguous row to existing entry if only one candidate has it.
            if res["status"] == "ambiguous":
                candidates = list(res.get("candidates") or [])
                matched_existing: list[tuple[dict[str, Any], int, str]] = []
                for cand in candidates:
                    cand_id = cand.get("id")
                    if not cand_id:
                        continue
                    cand_occ = occ_counts.get((cand_id, entry_date, entry_type, amt_str), 0) + 1
                    cand_skey = build_entry_source_key(
                        cand_id, entry_date, entry_type, amt_str, cand_occ
                    )
                    if cand_skey in existing_entry_keys:
                        matched_existing.append((cand, cand_occ, cand_skey))

                if len(matched_existing) == 1:
                    chosen_cand = matched_existing[0][0]
                    chosen_entry = registry.by_key.get(chosen_cand["customerKey"])
                    if chosen_entry is not None:
                        res = {"status": "matched", "customer": chosen_entry}
                elif len(matched_existing) == 0:
                    # Put the unique candidate with earlier imported entries first, still ask.
                    prior_cands = [
                        c for c in candidates if c.get("id") and c["id"] in imported_entry_customer_ids
                    ]
                    if len(prior_cands) == 1:
                        first_cand = prior_cands[0]
                        candidates = [first_cand] + [c for c in candidates if c is not first_cand]
                        res = dict(res, candidates=candidates)

            if res["status"] in ("conflict", "ambiguous", "error"):
                t_prob += 1
                err_msg = res.get("error") or "Customer match needs choice."
                row_issues["transactions"][row_key] = err_msg
                customer_conflicts.append({
                    "step": "transactions",
                    "rowKey": row_key,
                    "billKey": None,
                    "rowNumber": row_idx,
                    "billNumber": None,
                    "saleDate": row.get("date"),
                    "name": name,
                    "customerName": name,
                    "phone": phone,
                    "reason": err_msg,
                    "error": err_msg,
                    "candidates": res.get("candidates") or [],
                    "phoneCustomer": res.get("phoneCustomer"),
                    "nameCustomer": res.get("nameCustomer"),
                })
                continue

            if res.get("warning"):
                warnings.append(res["warning"])
                tx_warnings.append(res["warning"])

            cust_entry = res["customer"]
            if cust_entry is None:
                t_prob += 1
                row_issues["transactions"][row_key] = "Customer is required for transactions."
                continue

            if res["status"] == "created":
                new_customers.append(cust_entry)

            cust_id_str = str(cust_entry["resolved_id"])
            occ_sig = (cust_id_str, entry_date, entry_type, amt_str)
            occ_counts[occ_sig] = occ_counts.get(occ_sig, 0) + 1
            source_key = build_entry_source_key(
                cust_id_str, entry_date, entry_type, amt_str, occ_counts[occ_sig]
            )

            amt = Decimal(amt_str)
            signed = amt if entry_type == "GAVE" else -amt
            tx_file_balance[cust_entry["key"]] = tx_file_balance.get(cust_entry["key"], _ZERO) + signed

            if source_key in existing_entry_keys:
                t_existing += 1
            else:
                t_new += 1
                new_entries.append({
                    "customerKey": cust_entry["key"],
                    "seq": int(row["seq"]),
                    "date": entry_date,
                    "side": entry_type,
                    "amount": amt_str,
                    "note": row.get("note"),
                    "sourceKey": source_key,
                })

        if t_skipped > 0:
            skip_msg = (
                f"Transactions: {t_skipped} row(s) skipped "
                f"(total amount {_money_str(t_skipped_amount)})."
            )
            warnings.append(skip_msg)
            tx_warnings.append(skip_msg)

        step_summaries["transactions"] = {
            "present": True,
            "newCount": t_new,
            "existingCount": t_existing,
            "problemCount": t_prob,
            "skippedCount": t_skipped,
            "skippedAmount": _money_str(t_skipped_amount),
            "totals": tx_step.get("totals") or {},
            "warnings": tx_warnings,
        }
        if t_prob > 0:
            reasons.append(f"Transactions step has {t_prob} problem(s).")
    else:
        step_summaries["transactions"] = {
            "present": False,
            "newCount": 0,
            "existingCount": 0,
            "problemCount": 0,
            "skippedCount": 0,
            "skippedAmount": "0.00",
            "totals": {},
            "warnings": [],
        }

    # 4. Sales step
    sales_step = steps_data.get("sales")
    if sales_step:
        sa_new = sa_existing = sa_prob = sa_skipped = 0
        sa_skipped_amount = _ZERO
        sales_warnings = list(sales_step.get("warnings") or [])
        sale_occ_counts: dict[tuple, int] = {}

        for bill in sales_step.get("rows") or []:
            row_idx = bill.get("rowIndex")
            row_key = bill.get("rowKey") or bill.get("billKey") or f"b-{row_idx}"
            if bill.get("skipped"):
                sa_skipped += 1
                sa_skipped_amount += _q2(Decimal(str(bill.get("total") or "0.00")))
                continue
            if bill.get("problem"):
                sa_prob += 1
                row_issues["sales"][row_key] = str(bill["problem"])
                continue

            # Skip customer checks when this bill already exists in the gym.
            source_key = build_sale_source_key(bill, sale_occ_counts)
            if source_key in existing_sale_keys:
                sa_existing += 1
                continue

            user_res = bill.get("userResolution")
            cust_name = bill.get("customerName")
            phone = bill.get("phone")

            origin_key = f"file:sales:{row_key}"
            res = registry.resolve(
                cust_name,
                phone,
                allow_create=True,
                user_resolution=user_res,
                origin_key=origin_key,
            )
            if res["status"] in ("conflict", "ambiguous", "error"):
                sa_prob += 1
                err_msg = res.get("error") or "Customer match needs choice."
                row_issues["sales"][row_key] = err_msg
                customer_conflicts.append({
                    "step": "sales",
                    "rowKey": row_key,
                    "billKey": bill.get("billKey") or row_key,
                    "rowNumber": row_idx,
                    "billNumber": bill.get("billNumber"),
                    "saleDate": bill.get("saleDate"),
                    "name": cust_name,
                    "customerName": cust_name,
                    "phone": phone,
                    "reason": err_msg,
                    "error": err_msg,
                    "candidates": res.get("candidates") or [],
                    "phoneCustomer": res.get("phoneCustomer"),
                    "nameCustomer": res.get("nameCustomer"),
                })
                continue

            if res.get("warning"):
                warnings.append(res["warning"])
                sales_warnings.append(res["warning"])

            is_walkin = res["status"] in ("empty", "walkin")
            cust_entry = res["customer"]
            if res["status"] == "created" and cust_entry is not None:
                new_customers.append(cust_entry)

            if bill.get("matchStatus") == "ambiguous":
                flagged_bills.append({
                    "billKey": bill["billKey"],
                    "billNumber": bill.get("billNumber"),
                    "saleDate": bill.get("saleDate"),
                    "customerName": "Walk-in customer" if is_walkin else (cust_entry["name"] if cust_entry else cust_name),
                    "total": bill.get("total"),
                    "itemSum": bill.get("itemSum"),
                    "matchStatus": bill.get("matchStatus"),
                    "items": bill.get("items") or [],
                })

            sa_new += 1
            new_sales.append({
                "billKey": bill["billKey"],
                "isWalkIn": is_walkin,
                "customerKey": cust_entry["key"] if cust_entry else None,
                "resolvedCustomerName": "Walk-in customer" if is_walkin else (cust_entry["name"] if cust_entry else cust_name),
                "billNumber": bill.get("billNumber"),
                "saleDate": bill.get("saleDate"),
                "total": bill.get("total"),
                "received": bill.get("received"),
                "paymentMode": bill.get("paymentMode"),
                "status": bill.get("status"),
                "matchStatus": bill.get("matchStatus") or "ok",
                "matchedBy": bill.get("matchedBy") or "LINE_ORDER",
                "items": bill.get("items") or [],
                "sourceKey": source_key,
            })

        if sa_skipped > 0:
            skip_msg = (
                f"Sales: {sa_skipped} row(s) skipped "
                f"(total amount {_money_str(sa_skipped_amount)})."
            )
            warnings.append(skip_msg)
            sales_warnings.append(skip_msg)

        step_summaries["sales"] = {
            "present": True,
            "newCount": sa_new,
            "existingCount": sa_existing,
            "problemCount": sa_prob,
            "skippedCount": sa_skipped,
            "skippedAmount": _money_str(sa_skipped_amount),
            "totals": sales_step.get("totals") or {},
            "warnings": sales_warnings,
        }
        if sa_prob > 0:
            reasons.append(f"Sales step has {sa_prob} problem(s).")
    else:
        step_summaries["sales"] = {
            "present": False,
            "newCount": 0,
            "existingCount": 0,
            "problemCount": 0,
            "skippedCount": 0,
            "skippedAmount": "0.00",
            "totals": {},
            "warnings": [],
        }

    # 5. Warn strongly when customers file carries balances without a transactions file.
    if cust_step and cust_has_amounts and (cust_get_total + cust_give_total > _ZERO) and not tx_step:
        combined_total = _money_str(cust_get_total + cust_give_total)
        if cust_get_total > _ZERO and cust_give_total > _ZERO:
            warnings.append(
                f"IMPORTANT: Customer balances in this file (total {combined_total}; "
                f"You'll Get {_money_str(cust_get_total)}, You'll Give {_money_str(cust_give_total)}) "
                "are NOT saved because the Transactions step is missing."
            )
        else:
            warnings.append(
                f"IMPORTANT: Customer balances in this file (total {combined_total}) "
                "are NOT saved because the Transactions step is missing."
            )

    # 6. Balance check when both Customers (with amounts) and Transactions are uploaded.
    balance_mismatch_count = 0
    if cust_step and tx_step and cust_has_amounts:
        all_keys = sorted(set(cust_file_balance.keys()) | set(tx_file_balance.keys()))
        for key in all_keys:
            cust_entry = registry.by_key.get(key)
            c_amt = cust_file_balance.get(key, _ZERO)
            t_net = tx_file_balance.get(key, _ZERO)
            diff = _q2(c_amt - t_net)
            ok = diff == _ZERO
            if not ok:
                balance_mismatch_count += 1
            balance_checks.append({
                "customerName": cust_entry["name"] if cust_entry else key,
                "phone": cust_entry["phone"] if cust_entry else None,
                "customerAmount": _money_str(c_amt),
                "transactionsNet": _money_str(t_net),
                "difference": _money_str(diff),
                "ok": ok,
            })
        if balance_mismatch_count > 0:
            reasons.append(
                f"{balance_mismatch_count} customer(s) have a balance difference between Customers and Transactions."
            )

    has_any_step = any(bool(steps_data.get(s)) for s in VALID_STEPS)
    if not has_any_step:
        reasons.append("Upload at least one file before importing.")

    can_import = len(reasons) == 0

    preview = {
        "jobId": str(job.id),
        "category": job.category,
        "status": job.status,
        "canImport": can_import,
        "reasons": reasons,
        "steps": step_summaries,
        "balanceChecks": balance_checks,
        "balanceMismatchCount": balance_mismatch_count,
        "flaggedBills": flagged_bills,
        "customerConflicts": customer_conflicts,
        "warnings": warnings,
    }

    if not include_plan:
        return preview

    plan = {
        "new_customers": new_customers,
        "customer_phone_updates": customer_phone_updates,
        "new_stock": new_stock,
        "new_entries": new_entries,
        "new_sales": new_sales,
        "registry": registry,
        "all_customer_source_keys": all_customer_source_keys,
        "row_issues": row_issues,
    }
    return preview, plan
