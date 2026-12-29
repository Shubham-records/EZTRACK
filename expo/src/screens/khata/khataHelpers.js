import AsyncStorage from '@react-native-async-storage/async-storage';
import { format } from 'date-fns';
import { getStoredAuthScope, KHATA_CACHE_KEY_PREFIX } from '../../services/httpClient';
import { extractErrorMessage } from '../../services/api';
import { colors } from '../../theme/colors';

export const FILTER_OPTIONS = [
  { key: 'all', label: 'All' },
  { key: 'get', label: 'You will get' },
  { key: 'give', label: 'You will give' },
  { key: 'settled', label: 'Settled' },
];

export const PAYMENT_MODE_OPTIONS = [
  { key: '', label: 'None' },
  { key: 'CASH', label: 'Cash' },
  { key: 'UPI', label: 'UPI' },
  { key: 'CARD', label: 'Card' },
  { key: 'BANK', label: 'Bank' },
];

export function todayIso() {
  return format(new Date(), 'yyyy-MM-dd');
}

export function formatRupees(value) {
  if (value === null || value === undefined || value === '') return '0';
  const str = String(value).trim();
  const neg = str.startsWith('-');
  const clean = neg ? str.slice(1) : str;
  const [intRaw, decRaw = ''] = clean.split('.');
  const intNum = Number(intRaw || '0');
  const intText = Number.isFinite(intNum) ? intNum.toLocaleString('en-IN') : intRaw;
  const decDigits = decRaw.slice(0, 2).padEnd(2, '0');
  const hasCents = Number(decDigits || '0') > 0;
  const sign = neg ? '-' : '';
  return hasCents ? `${sign}${intText}.${decDigits}` : `${sign}${intText}`;
}

export function formatSignedRupees(value) {
  const text = formatRupees(value);
  if (text.startsWith('-')) return `-₹${text.slice(1)}`;
  return `₹${text}`;
}

export function absValueString(value) {
  const str = String(value ?? '0').trim();
  return str.startsWith('-') ? str.slice(1) : str;
}

export function balanceSign(value) {
  const num = Number(value || 0);
  if (num > 0) return 1;
  if (num < 0) return -1;
  return 0;
}

export function getBalanceMeta(balance, theme) {
  const sign = balanceSign(balance);
  if (sign > 0) {
    return {
      sign: 1,
      color: colors.success,
      label: 'You will get',
      amountText: `₹${formatRupees(balance)}`,
    };
  }
  if (sign < 0) {
    return {
      sign: -1,
      color: colors.danger,
      label: 'You will give',
      amountText: `₹${formatRupees(absValueString(balance))}`,
    };
  }
  return {
    sign: 0,
    color: theme?.colors?.textMuted || '#71717a',
    label: 'Settled',
    amountText: '₹0',
  };
}

export function formatKhataDate(value, emptyLabel = 'No entries') {
  if (!value) return emptyLabel;
  const raw = String(value).trim();
  const ymd = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (ymd) {
    const dt = new Date(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3]));
    if (!Number.isNaN(dt.getTime())) {
      return format(dt, 'dd MMM yyyy');
    }
  }
  const dt = new Date(raw);
  if (!Number.isNaN(dt.getTime())) {
    return format(dt, 'dd MMM yyyy');
  }
  return raw;
}

export function computeUnpaid(total, received) {
  const diff = (Number(total) || 0) - (Number(received) || 0);
  return Math.max(0, Math.round(diff * 100) / 100);
}

export function mergeUniqueById(existing = [], incoming = []) {
  const seen = new Set(existing.map((item) => String(item.id)));
  const next = [...existing];
  for (const item of incoming) {
    const key = String(item.id);
    if (!seen.has(key)) {
      seen.add(key);
      next.push(item);
    }
  }
  return next;
}

export function extractServerError(res, fallback) {
  if (res?.error && typeof res.error === 'string' && res.error.trim()) {
    return res.error.trim();
  }
  return extractErrorMessage(res?.data, fallback);
}

const resolveGymId = async (gymId) => {
  if (gymId) return String(gymId);
  const scope = await getStoredAuthScope();
  return scope?.gymId || null;
};

export async function saveKhataCache(payload, gymId = null) {
  try {
    const gid = await resolveGymId(gymId);
    if (!gid || !payload || !Array.isArray(payload.data)) return false;
    await AsyncStorage.setItem(
      `${KHATA_CACHE_KEY_PREFIX}${gid}`,
      JSON.stringify({
        savedAt: new Date().toISOString(),
        data: payload.data,
        totals: payload.totals || { youWillGet: '0.00', youWillGive: '0.00' },
        total: payload.total ?? payload.data.length,
      })
    );
    return true;
  } catch (_) {
    return false;
  }
}

export async function loadKhataCache(gymId = null) {
  try {
    const gid = await resolveGymId(gymId);
    if (!gid) return null;
    const raw = await AsyncStorage.getItem(`${KHATA_CACHE_KEY_PREFIX}${gid}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed?.data) ? parsed : null;
  } catch (_) {
    return null;
  }
}

export function filterCachedCustomers(list = [], filter = 'all', search = '') {
  const term = (search || '').trim().toLowerCase();
  const digits = term.replace(/\D/g, '');
  return list.filter((c) => {
    const sign = balanceSign(c.balance);
    if (filter === 'get' && sign <= 0) return false;
    if (filter === 'give' && sign >= 0) return false;
    if (filter === 'settled' && sign !== 0) return false;
    if (!term) return true;
    const nameMatch = String(c.name || '').toLowerCase().includes(term);
    const phoneStr = String(c.phone || '');
    const phoneMatch = phoneStr.toLowerCase().includes(term);
    const digitMatch = digits ? phoneStr.replace(/\D/g, '').includes(digits) : false;
    return nameMatch || phoneMatch || digitMatch;
  });
}
