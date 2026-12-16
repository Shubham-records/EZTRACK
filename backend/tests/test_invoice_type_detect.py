"""Unit tests for _detect_invoice_type."""

from routers.invoices import _detect_invoice_type


def test_new_admission_edit_reason():
    assert _detect_invoice_type("New Admission", None) == "Admission"


def test_admission_edit_reason():
    assert _detect_invoice_type("Admission", None) == "Admission"


def test_readmission_edit_reason():
    assert _detect_invoice_type("Re-Admission", None) == "Re-Admission"


def test_renewal_edit_reason():
    assert _detect_invoice_type("Renewal", None) == "Renewal"


def test_protein_edit_reason():
    assert _detect_invoice_type("Protein", None) == "Protein"


def test_none_reason_with_other_description():
    assert _detect_invoice_type(None, "Cardio - Monthly") == "Other"


def test_updated_reason_falls_back_to_admission_description():
    assert _detect_invoice_type("Invoice Updated", "Admission Fee") == "Admission"


def test_bulk_import_reason_falls_back_to_renewal_description():
    assert _detect_invoice_type("Bulk Import", "Renewal - Gold") == "Renewal"


def test_none_reason_and_none_description():
    assert _detect_invoice_type(None, None) == "Other"


def test_billing_reason_with_paid_suffix():
    assert _detect_invoice_type("New Admission | Paid: 100 | Balance: 50", "Cardio - Monthly") == "Admission"
    assert _detect_invoice_type("Re-Admission | Paid: 100", "Cardio - Monthly") == "Re-Admission"
    assert _detect_invoice_type("Renewal | Paid: 100", "Cardio - Monthly") == "Renewal"


def test_reason_case_and_spelling():
    assert _detect_invoice_type("READMISSION", None) == "Re-Admission"
    assert _detect_invoice_type("new admission", None) == "Admission"


def test_free_text_reason_uses_description():
    assert _detect_invoice_type("Corrected admission fee", "Renewal - Gold") == "Renewal"
