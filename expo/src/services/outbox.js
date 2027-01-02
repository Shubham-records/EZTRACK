import * as SQLite from 'expo-sqlite';
import NetInfo from '@react-native-community/netinfo';
import {
  sendNetworkRequest,
  getStoredAuthScope,
  extractErrorMessage,
} from './httpClient';
import { sendMultipartRequest, deleteLocalUploadFile } from './uploadQueue';

export const OUTBOX_DB_NAME = 'eztrack_outbox.db';
export const MAX_ATTEMPTS = 8;
export const MAX_NETWORK_ATTEMPTS = 50;
const PURGE_DONE_DAYS = 7;
const RECENT_DONE_HOURS = 24;

// Exact server error strings from backend/core/idempotency.py
const IDEMPOTENCY_409_IN_PROGRESS =
  'request with this idempotency-key is already in progress';
const IDEMPOTENCY_409_FAILED_UNKNOWN =
  'previous request with this idempotency-key failed after starting; retry with a new key';
const IDEMPOTENCY_422_KEY_REUSED =
  'idempotency-key reused with different request';

export const OUTBOX_STATUS = {
  PENDING: 'pending',
  SYNCING: 'syncing',
  DONE: 'done',
  FAILED: 'failed',
  CONFLICT: 'conflict',
  NEEDS_REVIEW: 'needs_review',
};

const listeners = new Set();
const enqueueListeners = new Set();
let dbPromise = null;
let flushMutex = null;
let rerunRequested = false;
let rerunIgnoreBackoff = false;
let rerunScope = null;

export const generateUuid = () => {
  if (typeof globalThis?.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  // RFC 4122 v4 fallback for environments without WebCrypto randomUUID
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
};

export const normalizeOutboxScope = (scope) => {
  if (!scope || !scope.gymId) return null;
  return {
    gymId: String(scope.gymId),
    userId: scope.userId ? String(scope.userId) : 'owner',
  };
};

const resolveScope = async (passedScope) => {
  const normalized = normalizeOutboxScope(passedScope);
  if (normalized) return normalized;
  return await getStoredAuthScope();
};

const notifyListeners = () => {
  listeners.forEach((cb) => {
    try {
      cb();
    } catch (_) {}
  });
};

export const subscribe = (callback) => {
  listeners.add(callback);
  return () => listeners.delete(callback);
};

const notifyEnqueueListeners = (items) => {
  enqueueListeners.forEach((cb) => {
    try {
      cb(items);
    } catch (_) {}
  });
};

export const subscribeEnqueue = (callback) => {
  enqueueListeners.add(callback);
  return () => enqueueListeners.delete(callback);
};

const ensureColumnExists = async (db, cols, columnName, columnDef) => {
  if (!cols.some((c) => c.name === columnName)) {
    await db.execAsync(`ALTER TABLE outbox ADD COLUMN ${columnName} ${columnDef};`);
  }
};

const BILL_PATHS = ['/api/members', '/api/members/renewal', '/api/members/re-admission'];

// A saved bill tells the server to send it on WhatsApp after the sync.
// The rule reads the row only, so rows of an older app version also count.
const offlineBillHeaders = (item) => {
  const path = normalizePath(item.path);
  const isBill =
    item.method === 'POST' &&
    (path === '/api/invoices' ||
      // A member with no amount has no bill.
      (BILL_PATHS.includes(path) && Number(parseBodyField(item.body)?.LastPaymentAmount) > 0));
  return isBill
    ? {
        'X-EZ-Offline-Bill': '1',
        // An age, not a time: a wrong phone clock does not change it.
        'X-EZ-Offline-Age': String(Math.max(0, Math.floor((Date.now() - Date.parse(item.created_at)) / 1000) || 0)),
      }
    : {};
};

const getDb = async () => {
  if (!dbPromise) {
    dbPromise = (async () => {
      const db = await SQLite.openDatabaseAsync(OUTBOX_DB_NAME);
      await db.execAsync(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS outbox (
          id TEXT PRIMARY KEY NOT NULL,
          created_at TEXT NOT NULL,
          gym_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          method TEXT NOT NULL,
          path TEXT NOT NULL,
          body TEXT,
          idempotency_key TEXT NOT NULL,
          status TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          network_attempts INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          last_status_code INTEGER,
          completed_at TEXT,
          entity_type TEXT,
          label TEXT,
          group_id TEXT,
          seq INTEGER NOT NULL DEFAULT 0,
          next_retry_at TEXT,
          request_type TEXT NOT NULL DEFAULT 'json',
          result_entity_id TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_outbox_scope_status
          ON outbox (gym_id, user_id, status, created_at, seq);
      `);
      const cols = await db.getAllAsync(`PRAGMA table_info(outbox)`);
      await ensureColumnExists(db, cols, 'network_attempts', 'INTEGER NOT NULL DEFAULT 0');
      await ensureColumnExists(db, cols, 'last_status_code', 'INTEGER');
      await ensureColumnExists(db, cols, 'completed_at', 'TEXT');
      await ensureColumnExists(db, cols, 'request_type', "TEXT NOT NULL DEFAULT 'json'");
      await ensureColumnExists(db, cols, 'result_entity_id', 'TEXT');
      // Reset any rows left in 'syncing' from an unexpected app termination
      await db.runAsync(
        `UPDATE outbox SET status = ? WHERE status = ?`,
        [OUTBOX_STATUS.PENDING, OUTBOX_STATUS.SYNCING]
      );
      // Purge done rows older than 7 days (unless part of a group that still has active steps)
      const purgeCutoff = new Date(
        Date.now() - PURGE_DONE_DAYS * 24 * 60 * 60 * 1000
      ).toISOString();
      await db.runAsync(
        `DELETE FROM outbox
         WHERE status = ?
           AND COALESCE(completed_at, created_at) < ?
           AND (
             group_id IS NULL
             OR NOT EXISTS (
               SELECT 1 FROM outbox AS sib
               WHERE sib.gym_id = outbox.gym_id
                 AND sib.user_id = outbox.user_id
                 AND sib.group_id = outbox.group_id
                 AND sib.status != ?
             )
           )`,
        [OUTBOX_STATUS.DONE, purgeCutoff, OUTBOX_STATUS.DONE]
      );
      return db;
    })();
  }
  return dbPromise;
};

export const computeBackoffMs = (attempts) => {
  const exp = Math.max(0, Number(attempts || 1) - 1);
  return Math.min(300000, 2000 * Math.pow(2, exp));
};

const parseBodyField = (rawBody) => {
  if (rawBody === null || rawBody === undefined) return null;
  if (typeof rawBody !== 'string') return rawBody;
  try {
    return JSON.parse(rawBody);
  } catch {
    return rawBody;
  }
};

const serializeBodyField = (body) => {
  if (body === null || body === undefined) return null;
  if (typeof body === 'string') return body;
  return JSON.stringify(body);
};

const normalizeRow = (row) => {
  if (!row) return null;
  const parsedBody = parseBodyField(row.body);
  const requestType =
    row.request_type ||
    (parsedBody && parsedBody.__type === 'multipart' ? 'multipart' : 'json');
  return {
    ...row,
    request_type: requestType,
    parsedBody,
  };
};

export const normalizePath = (urlOrPath) => {
  if (!urlOrPath || typeof urlOrPath !== 'string') return '';
  let path = urlOrPath.trim();
  const schemeIdx = path.indexOf('://');
  if (schemeIdx !== -1) {
    const slashIdx = path.indexOf('/', schemeIdx + 3);
    path = slashIdx !== -1 ? path.slice(slashIdx) : '/';
  }
  const qIdx = path.indexOf('?');
  if (qIdx !== -1) {
    path = path.slice(0, qIdx);
  }
  if (!path.startsWith('/')) path = `/${path}`;
  if (path.length > 1 && path.endsWith('/')) {
    path = path.slice(0, -1);
  }
  return path;
};

// POST /api/invoices/{id}/pay and /api/invoices/pending/{id}/pay
const PAYMENT_PATH_REGEX = /^\/api\/invoices\/(?:pending\/)?([^/]+)\/pay$/;
const MEMBER_ITEM_PATH_REGEX = /^\/api\/members\/[^/]+$/;
const MEMBER_IMAGE_PATH_REGEX = /^\/api\/members\/[^/]+\/image$/;
const INVOICE_ITEM_PATH_REGEX = /^\/api\/invoices\/(?!pending$|bulk-)[^/]+$/;
const EXPENSE_ITEM_PATH_REGEX = /^\/api\/expenses\/(?!bulk-|summary$|categories$)[^/]+$/;
const EXPENSE_RECEIPT_PATH_REGEX = /^\/api\/expenses\/[^/]+\/receipt$/;
const PROTEIN_ITEM_PATH_REGEX =
  /^\/api\/proteins\/(?!bulk-|brands$|low-stock$|summary$|lots$)[^/]+$/;
const PROTEIN_IMAGE_PATH_REGEX = /^\/api\/proteins\/[^/]+\/image$/;

export const buildLabelForRequest = (method, path, bodyObj) => {
  const norm = normalizePath(path);
  const parsed = typeof bodyObj === 'string' ? parseBodyField(bodyObj) : bodyObj;
  if (method === 'POST' && norm === '/api/members') {
    const name = parsed?.Name ? `: ${parsed.Name}` : '';
    return `Add member${name}`;
  }
  if (method === 'PUT' && MEMBER_ITEM_PATH_REGEX.test(norm)) {
    const name = parsed?.Name ? `: ${parsed.Name}` : '';
    return `Update member${name}`;
  }
  if (method === 'POST' && norm === '/api/members/bulk-delete') {
    const n = Array.isArray(parsed?.ids) ? parsed.ids.length : 0;
    return n > 1 ? `Delete ${n} members` : 'Delete member';
  }
  if (method === 'POST' && MEMBER_IMAGE_PATH_REGEX.test(norm)) {
    const name = parsed?.memberName ? `: ${parsed.memberName}` : '';
    return `Upload photo${name}`;
  }
  if (method === 'DELETE' && MEMBER_IMAGE_PATH_REGEX.test(norm)) {
    const name = parsed?.memberName ? `: ${parsed.memberName}` : '';
    return `Remove photo${name}`;
  }
  if (method === 'DELETE' && INVOICE_ITEM_PATH_REGEX.test(norm)) {
    return 'Delete invoice';
  }
  if (method === 'DELETE' && EXPENSE_ITEM_PATH_REGEX.test(norm)) {
    return 'Delete expense';
  }
  if (method === 'POST' && EXPENSE_RECEIPT_PATH_REGEX.test(norm)) {
    const d = parsed?.expenseDescription ? `: ${parsed.expenseDescription}` : '';
    return `Upload receipt${d}`;
  }
  if (method === 'POST' && norm === '/api/proteins') {
    const name = parsed?.ProductName ? `: ${parsed.ProductName}` : '';
    return `Add supplement${name}`;
  }
  if (method === 'PUT' && PROTEIN_ITEM_PATH_REGEX.test(norm)) {
    const name = parsed?.ProductName ? `: ${parsed.ProductName}` : '';
    return `Update supplement${name}`;
  }
  if (method === 'DELETE' && PROTEIN_ITEM_PATH_REGEX.test(norm)) {
    return 'Delete supplement';
  }
  if (method === 'POST' && PROTEIN_IMAGE_PATH_REGEX.test(norm)) {
    const name = parsed?.productName ? `: ${parsed.productName}` : '';
    return `Upload supplement photo${name}`;
  }
  if (method === 'DELETE' && PROTEIN_IMAGE_PATH_REGEX.test(norm)) {
    return 'Remove supplement photo';
  }
  if (method === 'POST' && norm === '/api/expenses') {
    const cat = parsed?.category || 'Expense';
    const amt = parsed?.amount ? ` (₹${parsed.amount})` : '';
    return `Expense: ${cat}${amt}`;
  }
  if (method === 'POST' && /^\/api\/proteins\/[^/]+\/adjust-stock$/.test(norm)) {
    const qty = Math.abs(Number(parsed?.adjustment || 0)) || 1;
    return `Supplement stock deduction (x${qty})`;
  }
  if (method === 'POST' && norm === '/api/invoices') {
    const cust = parsed?.customerName ? `: ${parsed.customerName}` : '';
    const total = parsed?.total ? ` (₹${parsed.total})` : '';
    return `Supplement invoice${cust}${total}`;
  }
  if (method === 'POST' && norm === '/api/members/renewal') {
    return `Renewal – ${parsed?.Name || 'member'}`;
  }
  if (method === 'POST' && norm === '/api/members/re-admission') {
    return `Re-admission – ${parsed?.Name || 'member'}`;
  }
  if (method === 'POST' && norm === '/api/invoices/pending') {
    const amt = parsed?.amount ? ` ₹${parsed.amount}` : '';
    return `Pending balance${amt} – ${parsed?.entityName || 'customer'}`;
  }
  if (method === 'POST' && PAYMENT_PATH_REGEX.test(norm)) {
    const amt = parsed?.amount ? ` ₹${parsed.amount}` : '';
    return `Payment${amt} – ${parsed?.customerName || parsed?.entityName || 'invoice'}`;
  }
  return `${method} ${norm}`;
};

export const inferEntityType = (method, path) => {
  const norm = normalizePath(path);
  if (method === 'POST' && norm === '/api/members') return 'member';
  if (method === 'PUT' && MEMBER_ITEM_PATH_REGEX.test(norm)) return 'member_update';
  if (method === 'POST' && norm === '/api/members/bulk-delete') return 'member_delete';
  if (method === 'POST' && MEMBER_IMAGE_PATH_REGEX.test(norm)) return 'member_photo_upload';
  if (method === 'DELETE' && MEMBER_IMAGE_PATH_REGEX.test(norm)) return 'member_photo_delete';
  if (method === 'POST' && norm === '/api/expenses') return 'expense';
  if (method === 'DELETE' && INVOICE_ITEM_PATH_REGEX.test(norm)) return 'invoice_delete';
  if (method === 'DELETE' && EXPENSE_ITEM_PATH_REGEX.test(norm)) return 'expense_delete';
  if (method === 'POST' && EXPENSE_RECEIPT_PATH_REGEX.test(norm)) return 'expense_receipt_upload';
  if (method === 'POST' && norm === '/api/proteins') return 'protein';
  if (method === 'PUT' && PROTEIN_ITEM_PATH_REGEX.test(norm)) return 'protein_update';
  if (method === 'DELETE' && PROTEIN_ITEM_PATH_REGEX.test(norm)) return 'protein_delete';
  if (method === 'POST' && PROTEIN_IMAGE_PATH_REGEX.test(norm)) return 'protein_photo_upload';
  if (method === 'DELETE' && PROTEIN_IMAGE_PATH_REGEX.test(norm)) return 'protein_photo_delete';
  if (method === 'POST' && /^\/api\/proteins\/[^/]+\/adjust-stock$/.test(norm)) {
    return 'supplement_stock';
  }
  if (method === 'POST' && norm === '/api/invoices') return 'supplement_invoice';
  if (method === 'POST' && norm === '/api/members/renewal') return 'member_renewal';
  if (method === 'POST' && norm === '/api/members/re-admission') return 'member_readmission';
  if (method === 'POST' && norm === '/api/invoices/pending') return 'pending_balance';
  if (method === 'POST' && PAYMENT_PATH_REGEX.test(norm)) return 'invoice_payment';
  return 'write';
};

/** A photo or receipt upload. It can be removed without its group. */
export const isUploadEntityType = (entityType) =>
  entityType === 'member_photo_upload' ||
  entityType === 'protein_photo_upload' ||
  entityType === 'expense_receipt_upload';

export const isUnknownOutcomeStatusCode = (statusCode) => {
  if (statusCode === null || statusCode === undefined) return false;
  const code = Number(statusCode);
  return (
    code === 0 ||
    code === 408 ||
    code === 425 ||
    code === 429 ||
    code >= 500
  );
};

export const isOutcomeUnknown = (item) => {
  if (!item) return false;
  if (item.status === OUTBOX_STATUS.NEEDS_REVIEW) return true;
  if (item.status === OUTBOX_STATUS.DONE) return false;
  const code = item.last_status_code;
  if (code === null || code === undefined) {
    return item.status !== OUTBOX_STATUS.CONFLICT;
  }
  return isUnknownOutcomeStatusCode(code);
};

const shouldRotateKeyOnRetry = (row) => {
  if (!row) return false;
  if (row.status === OUTBOX_STATUS.NEEDS_REVIEW) return true;
  if (
    row.status === OUTBOX_STATUS.FAILED ||
    row.status === OUTBOX_STATUS.CONFLICT
  ) {
    const code = row.last_status_code;
    if (code !== null && code !== undefined) {
      if (isUnknownOutcomeStatusCode(code)) {
        return false;
      }
      const numCode = Number(code);
      // Server answers (400/403/404/409/422 or other non-transient 4xx) rotate key
      return (
        numCode === 400 ||
        numCode === 403 ||
        numCode === 404 ||
        numCode === 409 ||
        numCode === 422 ||
        (numCode >= 400 && numCode < 500)
      );
    }
    return row.status === OUTBOX_STATUS.CONFLICT;
  }
  return false;
};

/** Sum of queued (not yet synced) due reductions (payment plus discount) per server invoice id. */
export const computePendingPayments = (outboxItems) => {
  const map = {};
  for (const item of outboxItems || []) {
    if (
      item.entity_type === 'invoice_payment' &&
      (item.status === OUTBOX_STATUS.PENDING || item.status === OUTBOX_STATUS.SYNCING)
    ) {
      const match = normalizePath(item.path).match(PAYMENT_PATH_REGEX);
      if (match) {
        const amt =
          Number(item.parsedBody?.amount || 0) + Number(item.parsedBody?.discount || 0);
        map[match[1]] = (map[match[1]] || 0) + (Number.isFinite(amt) ? amt : 0);
      }
    }
  }
  return map;
};

/** Sum of queued (not yet synced) discounts per server invoice id. */
export const computePendingDiscounts = (outboxItems) => {
  const map = {};
  for (const item of outboxItems || []) {
    if (
      item.entity_type === 'invoice_payment' &&
      (item.status === OUTBOX_STATUS.PENDING || item.status === OUTBOX_STATUS.SYNCING)
    ) {
      const match = normalizePath(item.path).match(PAYMENT_PATH_REGEX);
      const value = Number(item.parsedBody?.discount || 0);
      if (match && Number.isFinite(value)) map[match[1]] = (map[match[1]] || 0) + value;
    }
  }
  return map;
};

export const computePendingStockDeductions = (outboxItems) => {
  const map = {};
  for (const item of outboxItems || []) {
    if (
      item.entity_type === 'supplement_stock' &&
      (item.status === OUTBOX_STATUS.PENDING ||
        item.status === OUTBOX_STATUS.SYNCING)
    ) {
      const match = String(item.path || '').match(
        /^\/api\/proteins\/([^/]+)\/adjust-stock$/
      );
      if (match) {
        const id = match[1];
        const qty = Math.abs(Number(item.parsedBody?.adjustment || 0));
        map[id] = (map[id] || 0) + qty;
      }
    }
  }
  return map;
};

/**
 * Enqueue one item or an ordered array of items (sharing a single group_id).
 */
export const enqueue = async (itemOrItems, scopeArg = null) => {
  const scope = await resolveScope(scopeArg);
  if (!scope) {
    throw new Error('Cannot enqueue offline action without an authenticated gym/user scope');
  }

  const rawItems = Array.isArray(itemOrItems) ? itemOrItems : [itemOrItems];
  if (rawItems.length === 0) return [];

  const db = await getDb();
  const baseCreatedAt = Date.now();
  const sharedGroupId =
    rawItems.length > 1
      ? rawItems[0]?.group_id || rawItems[0]?.groupId || generateUuid()
      : rawItems[0]?.group_id || rawItems[0]?.groupId || null;

  const inserted = [];
  await db.withExclusiveTransactionAsync(async (txn) => {
    for (let i = 0; i < rawItems.length; i++) {
      const item = rawItems[i];
      const id = item.id || generateUuid();
      const createdAt = item.created_at || new Date(baseCreatedAt + i).toISOString();
      const method = (item.method || 'POST').toUpperCase();
      const path = normalizePath(item.path);
      const bodyStr = serializeBodyField(item.body);
      const idempotencyKey = item.idempotency_key || item.idempotencyKey || generateUuid();
      const entityType = item.entity_type || item.entityType || inferEntityType(method, path);
      const label = item.label || buildLabelForRequest(method, path, item.body);
      const groupId = sharedGroupId;
      const seq = item.seq !== undefined ? Number(item.seq) : i;
      const lastError = item.last_error ?? null;
      const lastStatusCode =
        item.last_status_code !== undefined ? item.last_status_code : null;
      const nextRetryAt = item.next_retry_at || item.nextRetryAt || null;
      const parsedForType = parseBodyField(bodyStr);
      const requestType =
        item.request_type ||
        item.requestType ||
        (parsedForType && parsedForType.__type === 'multipart' ? 'multipart' : 'json');

      await txn.runAsync(
        `INSERT INTO outbox (
          id, created_at, gym_id, user_id, method, path, body,
          idempotency_key, status, attempts, network_attempts, last_error,
          last_status_code, completed_at, entity_type, label, group_id, seq,
          next_retry_at, request_type, result_entity_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          createdAt,
          scope.gymId,
          scope.userId,
          method,
          path,
          bodyStr,
          idempotencyKey,
          OUTBOX_STATUS.PENDING,
          0,
          0,
          lastError,
          lastStatusCode,
          null,
          entityType,
          label,
          groupId,
          seq,
          nextRetryAt,
          requestType,
          null,
        ]
      );

      inserted.push({
        id,
        created_at: createdAt,
        gym_id: scope.gymId,
        user_id: scope.userId,
        method,
        path,
        body: bodyStr,
        parsedBody: parsedForType,
        idempotency_key: idempotencyKey,
        status: OUTBOX_STATUS.PENDING,
        attempts: 0,
        network_attempts: 0,
        last_error: lastError,
        last_status_code: lastStatusCode,
        completed_at: null,
        entity_type: entityType,
        label,
        group_id: groupId,
        seq,
        next_retry_at: nextRetryAt,
        request_type: requestType,
        result_entity_id: null,
      });
    }
  });

  notifyListeners();
  notifyEnqueueListeners(inserted);
  return Array.isArray(itemOrItems) ? inserted : inserted[0];
};

export const enqueueGroup = async (steps, scopeArg = null) => {
  if (!Array.isArray(steps) || steps.length === 0) return [];
  const groupId = generateUuid();
  const prepared = steps.map((s, idx) => ({
    ...s,
    group_id: groupId,
    seq: s.seq !== undefined ? s.seq : idx,
  }));
  return await enqueue(prepared, scopeArg);
};

const getRecentDoneCutoffIso = () =>
  new Date(Date.now() - RECENT_DONE_HOURS * 60 * 60 * 1000).toISOString();

export const list = async (scopeArg = null, { includeDone = true } = {}) => {
  const scope = await resolveScope(scopeArg);
  if (!scope) return [];
  const db = await getDb();
  const rows = includeDone
    ? await db.getAllAsync(
        `SELECT * FROM outbox
         WHERE gym_id = ? AND user_id = ?
           AND (status != ? OR COALESCE(completed_at, created_at) >= ?)
         ORDER BY created_at DESC, seq ASC`,
        [scope.gymId, scope.userId, OUTBOX_STATUS.DONE, getRecentDoneCutoffIso()]
      )
    : await db.getAllAsync(
        `SELECT * FROM outbox
         WHERE gym_id = ? AND user_id = ? AND status != ?
         ORDER BY created_at DESC, seq ASC`,
        [scope.gymId, scope.userId, OUTBOX_STATUS.DONE]
      );
  return (rows || []).map(normalizeRow);
};

export const counts = async (scopeArg = null) => {
  const empty = {
    pending: 0,
    syncing: 0,
    done: 0,
    failed: 0,
    conflict: 0,
    needs_review: 0,
    attention: 0,
    waiting: 0,
  };
  const scope = await resolveScope(scopeArg);
  if (!scope) return empty;
  const db = await getDb();
  const rows = await db.getAllAsync(
    `SELECT status, COUNT(*) as cnt
     FROM outbox
     WHERE gym_id = ? AND user_id = ?
       AND (status != ? OR COALESCE(completed_at, created_at) >= ?)
     GROUP BY status`,
    [scope.gymId, scope.userId, OUTBOX_STATUS.DONE, getRecentDoneCutoffIso()]
  );
  const res = { ...empty };
  for (const row of rows || []) {
    if (row.status && Object.prototype.hasOwnProperty.call(res, row.status)) {
      res[row.status] = Number(row.cnt) || 0;
    }
  }
  res.attention = res.failed + res.conflict + res.needs_review;
  res.waiting = res.pending + res.syncing + res.attention;
  return res;
};

const classifyFailure = (item, response) => {
  const status = response.status;
  const detail =
    extractErrorMessage(response.data, response.error || '') ||
    response.error ||
    `HTTP ${status}`;
  const detailNormalized = String(detail).trim().toLowerCase();

  if (response.authFailed || status === 401) {
    return { action: 'auth_pause', detail };
  }

  if (response.ok || (response.isReplay && status >= 200 && status < 300)) {
    return { action: 'done', detail: null };
  }

  // 423 READ_ONLY: account is read-only (trial/plan ended). Permanent for this item; never retry.
  if (status === 423) {
    return { action: 'terminal', status: OUTBOX_STATUS.FAILED, detail };
  }

  if (status === 422) {
    if (detailNormalized === IDEMPOTENCY_422_KEY_REUSED) {
      return { action: 'terminal', status: OUTBOX_STATUS.NEEDS_REVIEW, detail };
    }
    return { action: 'terminal', status: OUTBOX_STATUS.FAILED, detail };
  }

  if (status === 400) {
    if (
      item.path.includes('/adjust-stock') &&
      detailNormalized.includes('stock')
    ) {
      return { action: 'terminal', status: OUTBOX_STATUS.CONFLICT, detail };
    }
    return { action: 'terminal', status: OUTBOX_STATUS.FAILED, detail };
  }

  if (status === 409) {
    if (detailNormalized === IDEMPOTENCY_409_IN_PROGRESS) {
      return {
        action: 'retry_backoff',
        detail,
        exceedStatus: OUTBOX_STATUS.NEEDS_REVIEW,
        isNetworkError: false,
      };
    }
    if (detailNormalized === IDEMPOTENCY_409_FAILED_UNKNOWN) {
      return { action: 'terminal', status: OUTBOX_STATUS.NEEDS_REVIEW, detail };
    }
    return { action: 'terminal', status: OUTBOX_STATUS.CONFLICT, detail };
  }

  if (status === 404 && (item.method || '').toUpperCase() === 'DELETE') {
    return { action: 'done', detail: null };
  }

  if (status === 402 || status === 403 || status === 404) {
    return { action: 'terminal', status: OUTBOX_STATUS.FAILED, detail };
  }

  if (status === 0 || status === 408 || status === 425 || status === 429 || status >= 500) {
    return {
      action: 'retry_backoff',
      detail: detail || (status === 0 ? 'Network unavailable' : `Server error (${status})`),
      exceedStatus: OUTBOX_STATUS.FAILED,
      isNetworkError: status === 0,
    };
  }

  return { action: 'terminal', status: OUTBOX_STATUS.FAILED, detail };
};

const runFlushPass = async (scopeArg, options, summary) => {
  summary.authPaused = false;
  summary.offlineStopped = false;

  const scope = await resolveScope(scopeArg);
  if (!scope) return;

  try {
    // Only a hard "no connection" blocks the attempt. isInternetReachable can be
    // false/null on LAN or adb-reverse setups where the backend is still reachable,
    // so in that case we simply try the request and let backoff handle failures.
    const net = await NetInfo.fetch();
    if (net.isConnected === false) {
      summary.offlineStopped = true;
      return;
    }
  } catch (_) {}

  const db = await getDb();
  const pendingItems = await db.getAllAsync(
    `SELECT * FROM outbox
     WHERE gym_id = ? AND user_id = ? AND status = ?
     ORDER BY created_at ASC, seq ASC, id ASC`,
    [scope.gymId, scope.userId, OUTBOX_STATUS.PENDING]
  );

  if (!pendingItems || pendingItems.length === 0) {
    return;
  }

  const blockedGroups = new Set();

  // Pre-block any group that already has a failed/conflict/needs_review step
  const nonDoneGroupRows = await db.getAllAsync(
    `SELECT DISTINCT group_id FROM outbox
     WHERE gym_id = ? AND user_id = ? AND group_id IS NOT NULL
       AND status IN (?, ?, ?)`,
    [
      scope.gymId,
      scope.userId,
      OUTBOX_STATUS.FAILED,
      OUTBOX_STATUS.CONFLICT,
      OUTBOX_STATUS.NEEDS_REVIEW,
    ]
  );
  for (const row of nonDoneGroupRows || []) {
    if (row.group_id) blockedGroups.add(row.group_id);
  }

  const nowMs = Date.now();
  const groupEntityIds = new Map();

  for (const item of pendingItems) {
    if (item.group_id && blockedGroups.has(item.group_id)) {
      continue;
    }

    let markedSyncing = false;
    let shouldBreak = false;

    try {
      // Also ensure no earlier seq in this group is still pending/syncing
      if (item.group_id) {
        const earlierBlocking = await db.getFirstAsync(
          `SELECT id FROM outbox
           WHERE gym_id = ? AND user_id = ? AND group_id = ? AND seq < ? AND status != ?
           LIMIT 1`,
          [scope.gymId, scope.userId, item.group_id, item.seq, OUTBOX_STATUS.DONE]
        );
        if (earlierBlocking) {
          blockedGroups.add(item.group_id);
          continue;
        }
      }

      if (!options.ignoreBackoff && item.next_retry_at) {
        const retryMs = new Date(item.next_retry_at).getTime();
        if (!Number.isNaN(retryMs) && retryMs > nowMs) {
          summary.deferred += 1;
          if (item.group_id) blockedGroups.add(item.group_id);
          continue;
        }
      }

      // Verify caller is still logged in under the same scope
      const currentScope = await resolveScope(null);
      if (
        !currentScope ||
        currentScope.gymId !== scope.gymId ||
        currentScope.userId !== scope.userId
      ) {
        break;
      }

      await db.runAsync(
        `UPDATE outbox SET status = ? WHERE id = ? AND gym_id = ? AND user_id = ?`,
        [OUTBOX_STATUS.SYNCING, item.id, scope.gymId, scope.userId]
      );
      markedSyncing = true;
      notifyListeners();

      summary.processed += 1;

      const parsedBody = parseBodyField(item.body);
      const isMultipart =
        item.request_type === 'multipart' ||
        (parsedBody && parsedBody.__type === 'multipart');

      let resolvedPath = item.path || parsedBody?.pathTemplate || '';
      if (resolvedPath.includes('{memberId}') || resolvedPath.includes('{id}')) {
        let resolvedId = item.group_id ? groupEntityIds.get(item.group_id) : null;
        if (!resolvedId && item.group_id) {
          const prevRow = await db.getFirstAsync(
            `SELECT result_entity_id FROM outbox
             WHERE gym_id = ? AND user_id = ? AND group_id = ? AND seq < ?
               AND status = ? AND result_entity_id IS NOT NULL
             ORDER BY seq DESC LIMIT 1`,
            [scope.gymId, scope.userId, item.group_id, item.seq, OUTBOX_STATUS.DONE]
          );
          if (prevRow?.result_entity_id) {
            resolvedId = prevRow.result_entity_id;
          }
        }
        if (!resolvedId) {
          const nextAttempts = (Number(item.attempts) || 0) + 1;
          await db.runAsync(
            `UPDATE outbox
             SET status = ?, attempts = ?, last_error = ?, next_retry_at = NULL
             WHERE id = ? AND gym_id = ? AND user_id = ?`,
            [
              OUTBOX_STATUS.FAILED,
              nextAttempts,
              'Missing member ID from previous step',
              item.id,
              scope.gymId,
              scope.userId,
            ]
          );
          summary.failed += 1;
          if (item.group_id) blockedGroups.add(item.group_id);
          notifyListeners();
          continue;
        }
        resolvedPath = resolvedPath
          .replace('{memberId}', String(resolvedId))
          .replace('{id}', String(resolvedId));
        await db.runAsync(
          `UPDATE outbox SET path = ? WHERE id = ? AND gym_id = ? AND user_id = ?`,
          [resolvedPath, item.id, scope.gymId, scope.userId]
        );
      }

      const reqHeaders = {
        'Idempotency-Key': item.idempotency_key,
        ...offlineBillHeaders(item),
      };
      const response = isMultipart
        ? await sendMultipartRequest(resolvedPath, {
            method: item.method,
            fileUri: parsedBody?.fileUri,
            fileName: parsedBody?.fileName || 'photo.jpg',
            mimeType: parsedBody?.mimeType || 'image/jpeg',
            fieldName: parsedBody?.fieldName || 'file',
            idempotencyKey: item.idempotency_key,
          })
        : await sendNetworkRequest(resolvedPath, {
            method: item.method,
            headers: reqHeaders,
            body: item.body || undefined,
          });

      const verdict = classifyFailure(item, response);
      const statusCode = typeof response.status === 'number' ? response.status : null;

      if (verdict.action === 'done') {
        const completedAt = new Date().toISOString();
        const resultEntityId =
          response.data?.id || response.data?._id || response.data?.data?.id || null;
        if (item.group_id && resultEntityId) {
          groupEntityIds.set(item.group_id, String(resultEntityId));
        }
        await db.runAsync(
          `UPDATE outbox
           SET status = ?, network_attempts = 0, last_error = NULL,
               last_status_code = ?, completed_at = ?, next_retry_at = NULL,
               result_entity_id = COALESCE(?, result_entity_id)
           WHERE id = ? AND gym_id = ? AND user_id = ?`,
          [
            OUTBOX_STATUS.DONE,
            statusCode,
            completedAt,
            resultEntityId ? String(resultEntityId) : null,
            item.id,
            scope.gymId,
            scope.userId,
          ]
        );
        if (isMultipart && parsedBody?.fileUri) {
          await deleteLocalUploadFile(parsedBody.fileUri);
        }
        summary.succeeded += 1;
        notifyListeners();
        continue;
      }

      if (verdict.action === 'auth_pause') {
        // Revert back to pending without losing item or burning attempt count
        await db.runAsync(
          `UPDATE outbox
           SET status = ?, last_error = ?, last_status_code = ?
           WHERE id = ? AND gym_id = ? AND user_id = ?`,
          [
            OUTBOX_STATUS.PENDING,
            'Session expired — log in to resume sync',
            statusCode,
            item.id,
            scope.gymId,
            scope.userId,
          ]
        );
        summary.authPaused = true;
        notifyListeners();
        shouldBreak = true;
      } else if (verdict.action === 'terminal') {
        const nextAttempts = (Number(item.attempts) || 0) + 1;
        await db.runAsync(
          `UPDATE outbox
           SET status = ?, attempts = ?, last_error = ?, last_status_code = ?, next_retry_at = NULL
           WHERE id = ? AND gym_id = ? AND user_id = ?`,
          [
            verdict.status,
            nextAttempts,
            verdict.detail,
            statusCode,
            item.id,
            scope.gymId,
            scope.userId,
          ]
        );
        summary.failed += 1;
        if (item.group_id) blockedGroups.add(item.group_id);
        notifyListeners();
      } else if (verdict.action === 'retry_backoff') {
        if (verdict.isNetworkError) {
          // Status 0 network errors do not count toward MAX_ATTEMPTS; use separate higher cap
          const nextNetworkAttempts = (Number(item.network_attempts) || 0) + 1;
          if (nextNetworkAttempts >= MAX_NETWORK_ATTEMPTS) {
            await db.runAsync(
              `UPDATE outbox
               SET status = ?, network_attempts = ?, last_error = ?, last_status_code = ?, next_retry_at = NULL
               WHERE id = ? AND gym_id = ? AND user_id = ?`,
              [
                verdict.exceedStatus || OUTBOX_STATUS.FAILED,
                nextNetworkAttempts,
                verdict.detail,
                statusCode,
                item.id,
                scope.gymId,
                scope.userId,
              ]
            );
            summary.failed += 1;
          } else {
            const backoffMs = computeBackoffMs(nextNetworkAttempts);
            const nextRetryAt = new Date(Date.now() + backoffMs).toISOString();
            await db.runAsync(
              `UPDATE outbox
               SET status = ?, network_attempts = ?, last_error = ?, last_status_code = ?, next_retry_at = ?
               WHERE id = ? AND gym_id = ? AND user_id = ?`,
              [
                OUTBOX_STATUS.PENDING,
                nextNetworkAttempts,
                verdict.detail,
                statusCode,
                nextRetryAt,
                item.id,
                scope.gymId,
                scope.userId,
              ]
            );
            summary.deferred += 1;
          }
          if (item.group_id) blockedGroups.add(item.group_id);
          notifyListeners();
          summary.offlineStopped = true;
          shouldBreak = true;
        } else {
          const nextAttempts = (Number(item.attempts) || 0) + 1;
          if (nextAttempts >= MAX_ATTEMPTS) {
            await db.runAsync(
              `UPDATE outbox
               SET status = ?, attempts = ?, last_error = ?, last_status_code = ?, next_retry_at = NULL
               WHERE id = ? AND gym_id = ? AND user_id = ?`,
              [
                verdict.exceedStatus || OUTBOX_STATUS.FAILED,
                nextAttempts,
                verdict.detail,
                statusCode,
                item.id,
                scope.gymId,
                scope.userId,
              ]
            );
            summary.failed += 1;
          } else {
            const backoffMs = computeBackoffMs(nextAttempts);
            const nextRetryAt = new Date(Date.now() + backoffMs).toISOString();
            await db.runAsync(
              `UPDATE outbox
               SET status = ?, attempts = ?, last_error = ?, last_status_code = ?, next_retry_at = ?
               WHERE id = ? AND gym_id = ? AND user_id = ?`,
              [
                OUTBOX_STATUS.PENDING,
                nextAttempts,
                verdict.detail,
                statusCode,
                nextRetryAt,
                item.id,
                scope.gymId,
                scope.userId,
              ]
            );
            summary.deferred += 1;
          }
          if (item.group_id) blockedGroups.add(item.group_id);
          notifyListeners();
        }
      }
    } catch (itemErr) {
      console.error('Outbox item flush/DB update failed:', itemErr);
      if (markedSyncing) {
        try {
          await db.runAsync(
            `UPDATE outbox SET status = ?
             WHERE id = ? AND gym_id = ? AND user_id = ? AND status = ?`,
            [
              OUTBOX_STATUS.PENDING,
              item.id,
              scope.gymId,
              scope.userId,
              OUTBOX_STATUS.SYNCING,
            ]
          );
        } catch (revertErr) {
          console.error('Failed to revert outbox item to pending:', revertErr);
        }
      }
      if (item.group_id) blockedGroups.add(item.group_id);
      notifyListeners();
    }

    if (shouldBreak) {
      break;
    }
  }
};

export const flush = async (scopeArg = null, options = {}) => {
  if (flushMutex) {
    rerunRequested = true;
    if (options?.ignoreBackoff) {
      rerunIgnoreBackoff = true;
    }
    if (scopeArg) {
      rerunScope = scopeArg;
    }
    return flushMutex;
  }

  flushMutex = (async () => {
    const summary = {
      processed: 0,
      succeeded: 0,
      failed: 0,
      deferred: 0,
      authPaused: false,
      offlineStopped: false,
    };

    try {
      let currentScopeArg = scopeArg;
      let currentOptions = { ...options };

      while (true) {
        rerunRequested = false;
        rerunIgnoreBackoff = false;
        rerunScope = null;

        await runFlushPass(currentScopeArg, currentOptions, summary);

        if (!rerunRequested) {
          break;
        }
        currentScopeArg = rerunScope || currentScopeArg;
        currentOptions = { ignoreBackoff: rerunIgnoreBackoff };
      }

      return summary;
    } finally {
      rerunRequested = false;
      rerunIgnoreBackoff = false;
      rerunScope = null;
      flushMutex = null;
    }
  })();

  return flushMutex;
};

export const retry = async (id, scopeArg = null, { newKey = false } = {}) => {
  const scope = await resolveScope(scopeArg);
  if (!scope || !id) return false;
  const db = await getDb();
  const row = await db.getFirstAsync(
    `SELECT * FROM outbox WHERE id = ? AND gym_id = ? AND user_id = ?`,
    [id, scope.gymId, scope.userId]
  );
  if (!row) return false;

  const shouldRotateKey = Boolean(newKey) || shouldRotateKeyOnRetry(row);
  const nextKey = shouldRotateKey ? generateUuid() : row.idempotency_key;

  await db.runAsync(
    `UPDATE outbox
     SET status = ?, attempts = 0, network_attempts = 0, last_error = NULL,
         last_status_code = NULL, completed_at = NULL, next_retry_at = NULL, idempotency_key = ?
     WHERE id = ? AND gym_id = ? AND user_id = ?`,
    [OUTBOX_STATUS.PENDING, nextKey, id, scope.gymId, scope.userId]
  );
  notifyListeners();
  return true;
};

export const updateAndRetry = async (id, newBody, scopeArg = null) => {
  const scope = await resolveScope(scopeArg);
  if (!scope || !id) return false;
  const db = await getDb();
  const row = await db.getFirstAsync(
    `SELECT * FROM outbox WHERE id = ? AND gym_id = ? AND user_id = ?`,
    [id, scope.gymId, scope.userId]
  );
  if (!row) return false;

  const serialized = serializeBodyField(newBody);
  const newLabel = buildLabelForRequest(row.method, row.path, newBody);
  // Modified request body requires a fresh idempotency key (server rejects same key + changed hash with 422)
  const freshKey = generateUuid();

  await db.runAsync(
    `UPDATE outbox
     SET body = ?, label = ?, idempotency_key = ?, status = ?, attempts = 0,
         network_attempts = 0, last_error = NULL, last_status_code = NULL,
         completed_at = NULL, next_retry_at = NULL
     WHERE id = ? AND gym_id = ? AND user_id = ?`,
    [serialized, newLabel, freshKey, OUTBOX_STATUS.PENDING, id, scope.gymId, scope.userId]
  );
  notifyListeners();
  return true;
};

const cleanupRowUploadFile = async (row) => {
  const parsed = parseBodyField(row?.body);
  if (parsed?.__type === 'multipart' && parsed?.fileUri) {
    await deleteLocalUploadFile(parsed.fileUri);
  }
};

export const discard = async (id, scopeArg = null) => {
  const scope = await resolveScope(scopeArg);
  if (!scope || !id) return { ok: false, reason: 'invalid' };
  const db = await getDb();
  const row = await db.getFirstAsync(
    `SELECT id, group_id, status, entity_type, body FROM outbox WHERE id = ? AND gym_id = ? AND user_id = ?`,
    [id, scope.gymId, scope.userId]
  );
  if (!row) return { ok: false, reason: 'not_found' };

  if (row.status === OUTBOX_STATUS.SYNCING) {
    return {
      ok: false,
      reason: 'syncing',
      message: 'Cannot discard an item while it is syncing.',
    };
  }

  if (row.group_id) {
    const groupRows = await db.getAllAsync(
      `SELECT id, status, entity_type, body FROM outbox
       WHERE gym_id = ? AND user_id = ? AND group_id = ?`,
      [scope.gymId, scope.userId, row.group_id]
    );
    const hasSyncing = (groupRows || []).some(
      (g) => g.status === OUTBOX_STATUS.SYNCING
    );
    if (hasSyncing) {
      return {
        ok: false,
        reason: 'syncing',
        message: 'Cannot discard while a step in this sale is syncing.',
      };
    }

    if (row.status === OUTBOX_STATUS.DONE) {
      await db.runAsync(
        `DELETE FROM outbox WHERE id = ? AND gym_id = ? AND user_id = ?`,
        [id, scope.gymId, scope.userId]
      );
      await cleanupRowUploadFile(row);
    } else if (isUploadEntityType(row.entity_type)) {
      // Remove only the photo. The bill or record of the group must stay.
      await db.runAsync(
        `DELETE FROM outbox WHERE id = ? AND gym_id = ? AND user_id = ?`,
        [id, scope.gymId, scope.userId]
      );
      await cleanupRowUploadFile(row);
    } else {
      const hasDoneStep = (groupRows || []).some(
        (g) => g.status === OUTBOX_STATUS.DONE
      );
      if (hasDoneStep) {
        return {
          ok: false,
          reason: 'partial_group_done',
          message:
            'Stock for this sale has already been updated on the server. Please fix or retry this invoice instead of discarding.',
        };
      }
      // No step in the group is done -> discard the whole group together
      await db.runAsync(
        `DELETE FROM outbox
         WHERE gym_id = ? AND user_id = ? AND group_id = ?`,
        [scope.gymId, scope.userId, row.group_id]
      );
      for (const g of groupRows || []) {
        await cleanupRowUploadFile(g);
      }
    }
  } else {
    await db.runAsync(
      `DELETE FROM outbox WHERE id = ? AND gym_id = ? AND user_id = ?`,
      [id, scope.gymId, scope.userId]
    );
    await cleanupRowUploadFile(row);
  }
  notifyListeners();
  return { ok: true };
};

export const clearForUser = async (scopeArg = null, { onlyDone = false } = {}) => {
  const scope = await resolveScope(scopeArg);
  if (!scope) return 0;
  const db = await getDb();
  const rowsToDelete = onlyDone
    ? await db.getAllAsync(
        `SELECT body FROM outbox WHERE gym_id = ? AND user_id = ? AND status = ?`,
        [scope.gymId, scope.userId, OUTBOX_STATUS.DONE]
      )
    : await db.getAllAsync(
        `SELECT body FROM outbox WHERE gym_id = ? AND user_id = ?`,
        [scope.gymId, scope.userId]
      );
  const res = onlyDone
    ? await db.runAsync(
        `DELETE FROM outbox WHERE gym_id = ? AND user_id = ? AND status = ?`,
        [scope.gymId, scope.userId, OUTBOX_STATUS.DONE]
      )
    : await db.runAsync(
        `DELETE FROM outbox WHERE gym_id = ? AND user_id = ?`,
        [scope.gymId, scope.userId]
      );
  for (const r of rowsToDelete || []) {
    await cleanupRowUploadFile(r);
  }
  notifyListeners();
  return Number(res?.changes || 0);
};
