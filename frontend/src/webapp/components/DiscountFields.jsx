"use client";
import React, { useRef, useState } from 'react';

/** Round money to 2 decimals. */
export const toMoney = (value) => Math.round((parseFloat(value) || 0) * 100) / 100;

const rupees = (value) => `₹${toMoney(value).toLocaleString('en-IN')}`;

const discountInputClass =
  'w-28 text-right bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded px-2 py-1 text-sm focus:ring-1 focus:ring-primary outline-none disabled:opacity-50';

function Row({ label, children, strong = false }) {
  return (
    <div className={`flex justify-between items-center gap-3 text-sm ${strong ? 'font-bold text-zinc-900 dark:text-white' : ''}`}>
      <span className={strong ? '' : 'text-zinc-600 dark:text-zinc-400'}>{label}</span>
      {children}
    </div>
  );
}

// Keeps the typed text while the field has focus, so "0." does not disappear.
function DiscountInput({ value, onChange, testId, disabled = false }) {
  const [draft, setDraft] = useState(null);
  return (
    <input
      type="number"
      min="0"
      step="0.01"
      placeholder="0"
      aria-label="Discount"
      data-testid={testId}
      disabled={disabled}
      value={draft ?? (value ? String(value) : '')}
      onChange={(e) => {
        setDraft(e.target.value);
        onChange(e.target.value);
      }}
      onBlur={() => setDraft(null)}
      onWheel={(e) => e.target.blur()}
      className={discountInputClass}
    />
  );
}

const isEmpty = (value) => value === '' || value === null || value === undefined;

/**
 * "Paid" follows the total only while the user did not type in "Paid".
 */
export function usePaidFollow() {
  const touched = useRef(false);
  return {
    withTotal: (prev, total) => ({
      ...prev,
      LastPaymentAmount: total,
      paidAmount: touched.current ? prev.paidAmount : total,
    }),
    // An empty field is not a typed value.
    typed: (value) => { touched.current = value !== '' && value !== null; },
    reset: () => { touched.current = false; },
    error: (total, paid) => {
      if (isEmpty(paid)) {
        return toMoney(total) > 0 ? 'Enter the paid amount. Enter 0 if nothing is paid.' : '';
      }
      return touched.current && toMoney(paid) > toMoney(total) ? 'Paid is more than the total.' : '';
    },
  };
}

export function PaidError({ text }) {
  return text ? <p role="alert" data-testid="billing-paid-error" className="mt-1 text-xs font-medium text-rose-500">{text}</p> : null;
}

/**
 * Summary for admission, renewal and re-admission bills.
 * The total is the source of truth. The discount is the difference from the sum before discount.
 */
export function BillDiscountSummary({ planPrice, subtotal, total, paid, onTotalChange }) {
  const sum = toMoney(subtotal);
  const totalNum = toMoney(total);
  // The server records a discount only when the plan has a list price.
  const allowed = toMoney(planPrice) > 0;
  const hasTotal = total !== '' && total !== null && total !== undefined;
  const discount = allowed && hasTotal ? Math.max(0, toMoney(sum - totalNum)) : 0;
  const due = Math.max(0, toMoney(totalNum - toMoney(paid)));
  const noPaid = isEmpty(paid);

  return (
    <div className="space-y-2" data-testid="billing-summary">
      <Row label="Subtotal">
        <span data-testid="billing-subtotal">{rupees(discount > 0 ? sum : Math.max(sum, totalNum))}</span>
      </Row>
      <Row label="Discount (₹)">
        <DiscountInput
          testId="billing-discount"
          disabled={!allowed}
          value={discount}
          onChange={(raw) => {
            const next = Math.min(Math.max(0, toMoney(raw)), sum);
            onTotalChange(toMoney(sum - next));
          }}
        />
      </Row>
      <Row label="Total" strong><span>{rupees(totalNum)}</span></Row>
      <Row label="Paid"><span>{noPaid ? '—' : rupees(paid)}</span></Row>
      <Row label="Due" strong>
        <span data-testid="billing-due" className={!noPaid && due > 0 ? 'text-rose-500' : ''}>{noPaid ? '—' : rupees(due)}</span>
      </Row>
    </div>
  );
}

/** Return an error text for a payment on a due, or an empty string. */
export function checkDueDiscount(due, paid, discount) {
  const off = toMoney(discount);
  if (off < 0) return 'Discount cannot be below 0.';
  if (off > 0 && off > Math.max(0, toMoney(toMoney(due) - toMoney(paid)))) {
    return 'Discount is more than the due.';
  }
  return '';
}

/** Discount field and summary for a payment on a due. */
export function DueDiscount({ due, paid, discount, onChange, testId }) {
  const after = Math.max(0, toMoney(toMoney(due) - toMoney(paid) - toMoney(discount)));
  const error = checkDueDiscount(due, paid, discount);
  return (
    <div className="space-y-2">
      <Row label="Due"><span>{rupees(due)}</span></Row>
      <Row label="Paid now"><span>{rupees(paid)}</span></Row>
      <Row label="Discount (₹)">
        <DiscountInput testId={testId} value={discount} onChange={onChange} />
      </Row>
      <Row label="Due after this payment" strong>
        <span data-testid={`${testId}-due-after`}>{rupees(after)}</span>
      </Row>
      {error && <p role="alert" className="text-xs font-medium text-rose-500">{error}</p>}
    </div>
  );
}
