import NetInfo from '@react-native-community/netinfo';
import {
  STORAGE_KEYS,
  initBaseUrl,
  setBaseUrl,
  getBaseUrl,
  storeTokens,
  getAccessToken,
  getRefreshToken,
  getCsrfToken,
  clearAuthStorage,
  getStoredAuthScope,
  onUnauthorized,
  logoutRequest,
  handleUnauthorized,
  attemptRefresh,
  extractErrorMessage,
  parseResponseBody,
  buildFullUrl,
  sendNetworkRequest,
} from './httpClient';
import {
  enqueue,
  enqueueGroup,
  generateUuid,
  normalizePath,
  computeBackoffMs,
} from './outbox';

export {
  STORAGE_KEYS,
  initBaseUrl,
  setBaseUrl,
  getBaseUrl,
  storeTokens,
  getAccessToken,
  getRefreshToken,
  getCsrfToken,
  clearAuthStorage,
  onUnauthorized,
  logoutRequest,
  handleUnauthorized,
  attemptRefresh,
  extractErrorMessage,
};

const ADJUST_STOCK_REGEX = /^\/api\/proteins\/[^/]+\/adjust-stock$/;
const PAYMENT_REGEX = /^\/api\/invoices\/(?:pending\/)?[^/]+\/pay$/;

/**
 * Phase 1 offline write whitelist:
 * - POST /api/members
 * - POST /api/expenses
 * - POST /api/invoices
 * - POST /api/proteins/{id}/adjust-stock
 * Phase 2 (billing & payments):
 * - POST /api/members/renewal, /api/members/re-admission
 * - POST /api/invoices/pending
 * - POST /api/invoices/pending/{id}/pay, /api/invoices/{id}/pay
 */
export const isWhitelistedOfflineWrite = (method, url) => {
  if ((method || '').toUpperCase() !== 'POST') return false;
  const path = normalizePath(url);
  return (
    path === '/api/members' ||
    path === '/api/expenses' ||
    path === '/api/invoices' ||
    path === '/api/members/renewal' ||
    path === '/api/members/re-admission' ||
    path === '/api/invoices/pending' ||
    PAYMENT_REGEX.test(path) ||
    ADJUST_STOCK_REGEX.test(path)
  );
};

let lastNetState = null;
try {
  NetInfo.addEventListener((state) => {
    lastNetState = state;
  });
} catch (_) {}

export const isDeviceOnline = async () => {
  try {
    const state = await NetInfo.fetch();
    lastNetState = state;
    // isInternetReachable is unreliable (null/false on LAN/adb setups); status-0 fallback queues anyway
    return state.isConnected !== false && state.type !== 'none';
  } catch (_) {
    return lastNetState ? lastNetState.isConnected !== false : true;
  }
};

const OFFLINE_SAVE_ERROR = 'Could not save offline. Please sign in again while online.';

/**
 * Enqueue a single write. Never throws: returns a normal api result so screens
 * can show a clear error instead of a generic network failure.
 */
const queueSingle = async (item) => {
  try {
    const scope = await getStoredAuthScope();
    if (!scope) {
      return { ok: false, queued: false, data: null, status: 0, error: OFFLINE_SAVE_ERROR };
    }
    const queuedItem = await enqueue(item, scope);
    return { ok: true, queued: true, data: null, status: 0, error: null, queueItem: queuedItem };
  } catch (e) {
    console.warn('Offline enqueue failed', e);
    return {
      ok: false,
      queued: false,
      data: null,
      status: 0,
      error: `Could not save offline: ${e?.message || 'storage error'}`,
    };
  }
};

const parseBodyIfJsonString = (body) => {
  if (typeof body !== 'string') return body ?? null;
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
};

/**
 * Universal apiFetch wrapper for React Native / Expo.
 * Enqueues whitelisted Phase 1 POST writes when offline or on status 0 network failure.
 */
export const apiFetch = async (url, options = {}) => {
  if (!url || typeof url !== 'string') {
    return { ok: false, data: null, status: 0, error: 'Invalid API URL' };
  }

  const cleanUrl = url.trim();
  const method = (options.method || 'GET').toUpperCase();
  const whitelisted = !options.skipOfflineQueue && isWhitelistedOfflineWrite(method, cleanUrl);

  if (!whitelisted) {
    const res = await sendNetworkRequest(cleanUrl, options);
    return {
      ok: res.ok,
      data: res.data,
      status: res.status,
      error: res.error,
    };
  }

  const existingIdemKey =
    options.headers?.['Idempotency-Key'] ||
    options.headers?.['idempotency-key'] ||
    null;
  const idempotencyKey = existingIdemKey || generateUuid();
  const parsedBody = parseBodyIfJsonString(options.body);

  const baseItem = {
    method,
    path: cleanUrl,
    body: parsedBody,
    idempotency_key: idempotencyKey,
    entity_type: options.entityType,
    label: options.label,
    group_id: options.groupId,
    seq: options.seq,
  };

  // Offline check happens BEFORE any fetch: no doomed request for an expected condition.
  const online = await isDeviceOnline();
  if (!online) {
    return await queueSingle(baseItem);
  }

  const requestHeaders = {
    ...options.headers,
    'Idempotency-Key': idempotencyKey,
  };

  const res = await sendNetworkRequest(cleanUrl, {
    ...options,
    method,
    headers: requestHeaders,
  });

  if (res.status === 0 && !res.authFailed) {
    const nextRetryAt = new Date(Date.now() + computeBackoffMs(1)).toISOString();
    return await queueSingle({
      ...baseItem,
      last_status_code: 0,
      last_error: res.error || 'Network unavailable',
      next_retry_at: nextRetryAt,
    });
  }

  return {
    ok: res.ok,
    queued: false,
    data: res.data,
    status: res.status,
    error: res.error,
    isReplay: res.isReplay,
  };
};

export const api = {
  get: (url, options) => apiFetch(url, { ...options, method: 'GET' }),
  post: (url, body, options) =>
    apiFetch(url, {
      ...options,
      method: 'POST',
      body: JSON.stringify(body),
    }),
  put: (url, body, options) =>
    apiFetch(url, {
      ...options,
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  delete: (url, options) => apiFetch(url, { ...options, method: 'DELETE' }),
  extractErrorMessage,

  /**
   * Execute an ordered sequence of whitelisted Phase 1 writes (e.g. supplement stock adjustment + invoice).
   * If offline or a network failure occurs, queues the remaining steps as one ordered group.
   * Stops immediately on server validation/conflict errors so subsequent steps do not run.
   */
  postGroup: async (steps = []) => {
    if (!Array.isArray(steps) || steps.length === 0) {
      return { ok: false, queued: false, data: null, status: 0, error: 'No steps provided' };
    }

    const preparedSteps = steps.map((step, idx) => ({
      method: (step.method || 'POST').toUpperCase(),
      path: step.path,
      body: step.body,
      entity_type: step.entityType,
      label: step.label,
      idempotency_key: step.idempotencyKey || generateUuid(),
      seq: idx,
    }));

    const online = await isDeviceOnline();
    if (!online) {
      try {
        const scope = await getStoredAuthScope();
        if (!scope) {
          return { ok: false, queued: false, data: null, status: 0, error: OFFLINE_SAVE_ERROR };
        }
        const queueItems = await enqueueGroup(preparedSteps, scope);
        return { ok: true, queued: true, data: null, status: 0, error: null, queueItems };
      } catch (e) {
        console.warn('Offline enqueue failed', e);
        return {
          ok: false,
          queued: false,
          data: null,
          status: 0,
          error: `Could not save offline: ${e?.message || 'storage error'}`,
        };
      }
    }

    let lastResponse = null;
    for (let i = 0; i < preparedSteps.length; i++) {
      const step = preparedSteps[i];
      const res = await sendNetworkRequest(step.path, {
        method: step.method,
        headers: { 'Idempotency-Key': step.idempotency_key },
        body: JSON.stringify(step.body),
      });

      if (res.status === 0) {
        try {
          const scope = await getStoredAuthScope();
          if (!scope) {
            return { ok: false, queued: false, data: null, status: 0, error: OFFLINE_SAVE_ERROR };
          }
          const nextRetryAt = new Date(Date.now() + computeBackoffMs(1)).toISOString();
          const remaining = preparedSteps.slice(i).map((rem, offset) => ({
            ...rem,
            seq: offset,
            ...(offset === 0
              ? {
                  last_status_code: 0,
                  last_error: res.error || 'Network unavailable',
                  next_retry_at: nextRetryAt,
                }
              : {}),
          }));
          const queueItems =
            remaining.length > 1
              ? await enqueueGroup(remaining, scope)
              : [await enqueue(remaining[0], scope)];
          return {
            ok: true,
            queued: true,
            data: null,
            status: 0,
            error: null,
            partialCompletedCount: i,
            queueItems,
          };
        } catch (e) {
          console.warn('Offline enqueue failed', e);
          return {
            ok: false,
            queued: false,
            data: null,
            status: 0,
            error: `Could not save offline: ${e?.message || 'storage error'}`,
          };
        }
      }

      if (!res.ok) {
        return {
          ok: false,
          queued: false,
          data: res.data,
          status: res.status,
          error: res.error,
          failedStepIndex: i,
        };
      }
      lastResponse = res;
    }

    return {
      ok: true,
      queued: false,
      data: lastResponse?.data ?? null,
      status: lastResponse?.status ?? 200,
      error: null,
    };
  },

  /**
   * Upload a file (e.g. member avatar, receipt, or protein image) in React Native
   */
  uploadFile: async (url, fileUri, fileName = 'upload.jpg', mimeType = 'image/jpeg', fieldName = 'file') => {
    const fullUrl = buildFullUrl(url);
    const token = await getAccessToken();
    const csrfToken = await getCsrfToken();

    const formData = new FormData();
    formData.append(fieldName, {
      uri: fileUri,
      name: fileName,
      type: mimeType,
    });

    const headers = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;
    if (csrfToken) headers['X-CSRF-Token'] = csrfToken;

    try {
      const response = await fetch(fullUrl, {
        method: 'POST',
        credentials: 'omit',
        headers,
        body: formData,
      });

      if (response.status === 401) {
        await handleUnauthorized();
        return { ok: false, data: null, status: 401, error: 'Unauthorized' };
      }

      const data = await parseResponseBody(response);

      return {
        ok: response.ok,
        data,
        status: response.status,
        error: response.ok ? null : extractErrorMessage(data),
      };
    } catch (error) {
      console.error('File Upload Error:', error);
      return { ok: false, data: null, status: 0, error: error.message };
    }
  },
};

export default api;
