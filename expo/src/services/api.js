import NetInfo from '@react-native-community/netinfo';
import {
  STORAGE_KEYS,
  initBaseUrl,
  setBaseUrl,
  getBaseUrl,
  buildFullUrl,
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
  sendNetworkRequest,
  isBackendReachable,
  setBackendReachable,
  onReachabilityChange,
  probeBackendReachability,
} from './httpClient';
import {
  enqueue,
  enqueueGroup,
  generateUuid,
  normalizePath,
  computeBackoffMs,
} from './outbox';
import {
  persistUploadFile,
  deleteLocalUploadFile,
  sendMultipartRequest,
} from './uploadQueue';

export {
  STORAGE_KEYS,
  initBaseUrl,
  setBaseUrl,
  getBaseUrl,
  buildFullUrl,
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
  isBackendReachable,
  setBackendReachable,
  onReachabilityChange,
  probeBackendReachability,
};

const ADJUST_STOCK_REGEX = /^\/api\/proteins\/[^/]+\/adjust-stock$/;
const PAYMENT_REGEX = /^\/api\/invoices\/(?:pending\/)?[^/]+\/pay$/;
const MEMBER_ITEM_REGEX = /^\/api\/members\/[^/]+$/;
const MEMBER_IMAGE_REGEX = /^\/api\/members\/[^/]+\/image$/;
// Real server ids only: never queue a write against a fake offline-created id
// (outbox-*) or an unresolved '{id}' placeholder unless it belongs to a group after its create.
const REAL_ID = '(?!outbox-)[^/{]+';
const INVOICE_ITEM_REGEX = new RegExp(`^/api/invoices/(?!pending$|bulk-)${REAL_ID}$`);
const EXPENSE_ITEM_REGEX = new RegExp(`^/api/expenses/(?!bulk-|summary$|categories$)${REAL_ID}$`);
const EXPENSE_RECEIPT_REGEX = new RegExp(`^/api/expenses/${REAL_ID}/receipt$`);
const PROTEIN_ITEM_REGEX = new RegExp(
  `^/api/proteins/(?!bulk-|brands$|low-stock$|summary$|lots$)${REAL_ID}$`
);
const PROTEIN_IMAGE_REGEX = new RegExp(`^/api/proteins/${REAL_ID}/image$`);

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
 * Phase 3 (member parity):
 * - PUT /api/members/{id}
 * - POST /api/members/bulk-delete (single delete; backend has no DELETE /api/members/{id})
 * - DELETE /api/members/{id}/image
 * Phase 4 (finance & supplements parity):
 * - DELETE /api/invoices/{id}, DELETE /api/expenses/{id}
 * - POST /api/proteins, PUT/DELETE /api/proteins/{id}
 * - DELETE /api/proteins/{id}/image
 * (multipart uploads go through postGroup / uploadFile; bulk deletes stay online-only)
 */
export const isWhitelistedOfflineWrite = (method, url) => {
  const upperMethod = (method || '').toUpperCase();
  const path = normalizePath(url);
  if (upperMethod === 'POST') {
    return (
      path === '/api/members' ||
      path === '/api/expenses' ||
      path === '/api/proteins' ||
      path === '/api/invoices' ||
      path === '/api/members/renewal' ||
      path === '/api/members/re-admission' ||
      path === '/api/members/bulk-delete' ||
      path === '/api/invoices/pending' ||
      PAYMENT_REGEX.test(path) ||
      ADJUST_STOCK_REGEX.test(path)
    );
  }
  if (upperMethod === 'PUT') {
    return MEMBER_ITEM_REGEX.test(path) || PROTEIN_ITEM_REGEX.test(path);
  }
  if (upperMethod === 'DELETE') {
    return (
      MEMBER_IMAGE_REGEX.test(path) ||
      INVOICE_ITEM_REGEX.test(path) ||
      EXPENSE_ITEM_REGEX.test(path) ||
      PROTEIN_ITEM_REGEX.test(path) ||
      PROTEIN_IMAGE_REGEX.test(path)
    );
  }
  return false;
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
  patch: (url, body, options) =>
    apiFetch(url, {
      ...options,
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  delete: (url, options) => apiFetch(url, { ...options, method: 'DELETE' }),
  extractErrorMessage,

  /**
   * Execute an ordered sequence of whitelisted writes (e.g. supplement stock adjustment + invoice,
   * or member create + photo upload).
   * If offline or a network failure occurs, queues the remaining steps as one ordered group.
   * Stops immediately on server validation/conflict errors so subsequent steps do not run.
   */
  postGroup: async (steps = []) => {
    if (!Array.isArray(steps) || steps.length === 0) {
      return { ok: false, queued: false, data: null, status: 0, error: 'No steps provided' };
    }

    const preparedSteps = [];
    for (let idx = 0; idx < steps.length; idx++) {
      const step = steps[idx];
      const isMultipart =
        step.requestType === 'multipart' ||
        (step.body && step.body.__type === 'multipart');
      let body = step.body;
      if (isMultipart && body?.fileUri) {
        const persistedUri = await persistUploadFile(
          body.fileUri,
          body.fileName || 'photo.jpg',
          body.mimeType || 'image/jpeg'
        );
        body = {
          ...body,
          __type: 'multipart',
          fileUri: persistedUri,
        };
      }
      preparedSteps.push({
        method: (step.method || 'POST').toUpperCase(),
        path: step.path,
        body,
        request_type: isMultipart ? 'multipart' : 'json',
        entity_type: step.entityType,
        label: step.label,
        idempotency_key: step.idempotencyKey || generateUuid(),
        seq: idx,
      });
    }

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
    let lastEntityId = null;
    const stepResponses = [];

    for (let i = 0; i < preparedSteps.length; i++) {
      const step = preparedSteps[i];
      let resolvedPath = step.path || '';
      if (
        (resolvedPath.includes('{memberId}') || resolvedPath.includes('{id}')) &&
        lastEntityId
      ) {
        resolvedPath = resolvedPath
          .replace('{memberId}', lastEntityId)
          .replace('{id}', lastEntityId);
      }

      const res =
        step.request_type === 'multipart'
          ? await sendMultipartRequest(resolvedPath, {
              method: step.method,
              fileUri: step.body?.fileUri,
              fileName: step.body?.fileName || 'photo.jpg',
              mimeType: step.body?.mimeType || 'image/jpeg',
              fieldName: step.body?.fieldName || 'file',
              idempotencyKey: step.idempotency_key,
            })
          : await sendNetworkRequest(resolvedPath, {
              method: step.method,
              headers: { 'Idempotency-Key': step.idempotency_key },
              body: JSON.stringify(step.body),
            });

      if (res.status === 0 && !res.authFailed) {
        try {
          const scope = await getStoredAuthScope();
          if (!scope) {
            return {
              ok: false,
              queued: false,
              data: null,
              results: stepResponses,
              status: 0,
              error: OFFLINE_SAVE_ERROR,
              partialCompletedCount: i,
            };
          }
          const nextRetryAt = new Date(Date.now() + computeBackoffMs(1)).toISOString();
          const remaining = preparedSteps.slice(i).map((rem, offset) => {
            const remPath =
              lastEntityId &&
              rem.path &&
              (rem.path.includes('{memberId}') || rem.path.includes('{id}'))
                ? rem.path
                    .replace('{memberId}', lastEntityId)
                    .replace('{id}', lastEntityId)
                : rem.path;
            return {
              ...rem,
              path: remPath,
              seq: offset,
              ...(offset === 0
                ? {
                    last_status_code: 0,
                    last_error: res.error || 'Network unavailable',
                    next_retry_at: nextRetryAt,
                  }
                : {}),
            };
          });
          const queueItems =
            remaining.length > 1
              ? await enqueueGroup(remaining, scope)
              : [await enqueue(remaining[0], scope)];
          return {
            ok: true,
            queued: true,
            data: lastResponse?.data ?? null,
            results: stepResponses,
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
            results: stepResponses,
            status: 0,
            error: `Could not save offline: ${e?.message || 'storage error'}`,
            partialCompletedCount: i,
          };
        }
      }

      if (!res.ok) {
        return {
          ok: false,
          queued: false,
          data: res.data,
          results: stepResponses,
          status: res.status,
          error: res.error,
          failedStepIndex: i,
        };
      }

      if (step.request_type === 'multipart' && step.body?.fileUri) {
        await deleteLocalUploadFile(step.body.fileUri);
      }

      const entityId = res.data?.id || res.data?._id || res.data?.data?.id || null;
      if (entityId) {
        lastEntityId = String(entityId);
      }
      stepResponses.push(res);
      lastResponse = res;
    }

    return {
      ok: true,
      queued: false,
      data: lastResponse?.data ?? null,
      results: stepResponses,
      status: lastResponse?.status ?? 200,
      error: null,
    };
  },

  /**
   * Send a JSON write and an optional member photo in one ordered group.
   * Keep the local photo until the upload finishes or fails on a saved bill.
   */
  postWithPhoto: async (path, body, photo, options = {}) => {
    const { label, entityType, memberName } = options || {};
    if (!photo?.uri) {
      return api.post(path, body, { label, entityType });
    }

    let persistedUri = null;
    try {
      persistedUri = await persistUploadFile(
        photo.uri,
        photo.fileName || 'photo.jpg',
        photo.mimeType || 'image/jpeg'
      );
    } catch (e) {
      const res = await api.post(path, body, { label, entityType });
      return {
        ...res,
        photoError: e?.message || 'Could not copy photo for upload',
      };
    }

    const photoMemberName = memberName || body?.Name || '';
    const res = await api.postGroup([
      {
        method: 'POST',
        path,
        body,
        entityType,
        label,
      },
      {
        method: 'POST',
        path: '/api/members/{memberId}/image',
        requestType: 'multipart',
        entityType: 'member_photo_upload',
        label: photoMemberName ? `Upload photo: ${photoMemberName}` : 'Upload photo',
        body: {
          __type: 'multipart',
          fileUri: persistedUri,
          fileName: photo.fileName || 'photo.jpg',
          mimeType: photo.mimeType || 'image/jpeg',
          fieldName: 'file',
          pathTemplate: '/api/members/{memberId}/image',
          memberName: photoMemberName || null,
        },
      },
    ]);

    if (res.ok && !res.queued) {
      return {
        ok: true,
        queued: false,
        data: res.results?.[0]?.data ?? null,
        status: res.results?.[0]?.status ?? res.status ?? 200,
        error: null,
      };
    }

    if (res.ok && res.queued) {
      if (res.partialCompletedCount === 1) {
        return {
          ok: true,
          queued: false,
          data: res.results?.[0]?.data ?? null,
          status: res.results?.[0]?.status ?? 200,
          error: null,
          photoQueued: true,
        };
      }
      return res;
    }

    // The bill is saved. A second save would make a second bill.
    if (res.failedStepIndex === 1 || res.partialCompletedCount === 1) {
      await deleteLocalUploadFile(persistedUri);
      return {
        ok: true,
        queued: false,
        data: res.results?.[0]?.data ?? null,
        status: res.results?.[0]?.status ?? 200,
        error: null,
        photoError: res.error || extractErrorMessage(res.data, 'Photo upload failed'),
      };
    }

    await deleteLocalUploadFile(persistedUri);
    return res;
  },

  /**
   * Upload a file (e.g. member avatar, receipt, or protein image) in React Native.
   * Member photo uploads (/api/members/{id}/image) persist locally and queue in the outbox if offline.
   */
  uploadFile: async (
    url,
    fileUri,
    fileName = 'upload.jpg',
    mimeType = 'image/jpeg',
    fieldName = 'file',
    options = {}
  ) => {
    const cleanUrl = (url || '').trim();
    const path = normalizePath(cleanUrl);
    const canQueueOffline =
      !options.skipOfflineQueue &&
      (MEMBER_IMAGE_REGEX.test(path) ||
        EXPENSE_RECEIPT_REGEX.test(path) ||
        PROTEIN_IMAGE_REGEX.test(path));
    const defaultUploadType = MEMBER_IMAGE_REGEX.test(path)
      ? 'member_photo_upload'
      : EXPENSE_RECEIPT_REGEX.test(path)
      ? 'expense_receipt_upload'
      : 'protein_photo_upload';
    const idempotencyKey = options.idempotencyKey || generateUuid();

    if (canQueueOffline) {
      let persistedUri = fileUri;
      try {
        persistedUri = await persistUploadFile(fileUri, fileName, mimeType);
      } catch (e) {
        return {
          ok: false,
          queued: false,
          data: null,
          status: 0,
          error: `Could not prepare photo for upload: ${e?.message || 'file error'}`,
        };
      }

      const multipartItem = {
        method: 'POST',
        path,
        request_type: 'multipart',
        body: {
          __type: 'multipart',
          fileUri: persistedUri,
          fileName,
          mimeType,
          fieldName,
          memberName: options.memberName || null,
        },
        idempotency_key: idempotencyKey,
        entity_type: options.entityType || defaultUploadType,
        label:
          options.label ||
          (options.memberName ? `Upload photo: ${options.memberName}` : 'Upload photo'),
      };

      const online = await isDeviceOnline();
      if (!online) {
        const queuedRes = await queueSingle(multipartItem);
        if (!queuedRes.ok) {
          await deleteLocalUploadFile(persistedUri);
        } else {
          queuedRes.data = { localUri: persistedUri };
        }
        return queuedRes;
      }

      const res = await sendMultipartRequest(cleanUrl, {
        method: 'POST',
        fileUri: persistedUri,
        fileName,
        mimeType,
        fieldName,
        idempotencyKey,
      });

      if (res.status === 0 && !res.authFailed) {
        const nextRetryAt = new Date(Date.now() + computeBackoffMs(1)).toISOString();
        const queuedRes = await queueSingle({
          ...multipartItem,
          last_status_code: 0,
          last_error: res.error || 'Network unavailable',
          next_retry_at: nextRetryAt,
        });
        if (!queuedRes.ok) {
          await deleteLocalUploadFile(persistedUri);
        } else {
          queuedRes.data = { localUri: persistedUri };
        }
        return queuedRes;
      }

      await deleteLocalUploadFile(persistedUri);
      return {
        ok: res.ok,
        queued: false,
        data: res.data,
        status: res.status,
        error: res.error,
      };
    }

    const res = await sendMultipartRequest(cleanUrl, {
      method: 'POST',
      fileUri,
      fileName,
      mimeType,
      fieldName,
      idempotencyKey,
    });
    return {
      ok: res.ok,
      queued: false,
      data: res.data,
      status: res.status,
      error: res.error,
    };
  },
};

export default api;
