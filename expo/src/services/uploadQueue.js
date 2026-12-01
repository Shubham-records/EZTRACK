import * as FileSystem from 'expo-file-system/legacy';
import {
  buildFullUrl,
  getAccessToken,
  getCsrfToken,
  attemptRefreshDetailed,
  handleUnauthorized,
  parseResponseBody,
  extractErrorMessage,
} from './httpClient';

const PENDING_UPLOADS_SUBDIR = 'pending_uploads';

export const getPendingUploadsDir = () => {
  const base = FileSystem.documentDirectory || FileSystem.cacheDirectory || '';
  if (!base) return '';
  return base.endsWith('/')
    ? `${base}${PENDING_UPLOADS_SUBDIR}/`
    : `${base}/${PENDING_UPLOADS_SUBDIR}/`;
};

const guessExtension = (uri = '', fileName = '', mimeType = '') => {
  const fromName = String(fileName || uri).split('?')[0].split('.').pop();
  if (fromName && /^[a-zA-Z0-9]{2,5}$/.test(fromName)) {
    return fromName.toLowerCase();
  }
  if (mimeType === 'image/png') return 'png';
  if (mimeType === 'image/webp') return 'webp';
  return 'jpg';
};

/**
 * Copy a picked temporary image URI into persistent documentDirectory storage
 * so the file survives app restarts and OS temp-cache cleanups until synced.
 */
export const persistUploadFile = async (sourceUri, fileName = 'photo.jpg', mimeType = 'image/jpeg') => {
  if (!sourceUri) {
    throw new Error('No source file URI provided');
  }
  const dir = getPendingUploadsDir();
  if (!dir) {
    throw new Error('Document directory is unavailable');
  }

  // Already persisted in our pending_uploads directory
  if (sourceUri.startsWith(dir)) {
    const info = await FileSystem.getInfoAsync(sourceUri);
    if (info?.exists) return sourceUri;
  }

  await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
  const ext = guessExtension(sourceUri, fileName, mimeType);
  const uniqueName = `upload_${Date.now()}_${Math.random().toString(36).slice(2, 10)}.${ext}`;
  const destUri = `${dir}${uniqueName}`;

  await FileSystem.copyAsync({
    from: sourceUri,
    to: destUri,
  });

  return destUri;
};

/** Remove a locally persisted upload file after successful sync or discard. */
export const deleteLocalUploadFile = async (fileUri) => {
  if (!fileUri || typeof fileUri !== 'string') return;
  try {
    const dir = getPendingUploadsDir();
    if (dir && !fileUri.startsWith(dir)) {
      return;
    }
    await FileSystem.deleteAsync(fileUri, { idempotent: true });
  } catch (_) {}
};

/** Check whether a local file URI exists on disk. */
export const localFileExists = async (fileUri) => {
  if (!fileUri || typeof fileUri !== 'string') return false;
  try {
    const info = await FileSystem.getInfoAsync(fileUri);
    return Boolean(info?.exists);
  } catch (_) {
    return false;
  }
};

const buildMultipartBody = (fileUri, fileName, mimeType, fieldName) => {
  const formData = new FormData();
  formData.append(fieldName || 'file', {
    uri: fileUri,
    name: fileName || 'photo.jpg',
    type: mimeType || 'image/jpeg',
  });
  return formData;
};

/**
 * Send a multipart/form-data file upload with Bearer auth, CSRF token,
 * Idempotency-Key, and automatic 401 token refresh + single retry.
 */
export const sendMultipartRequest = async (
  url,
  {
    method = 'POST',
    fileUri,
    fileName = 'photo.jpg',
    mimeType = 'image/jpeg',
    fieldName = 'file',
    idempotencyKey = null,
  } = {}
) => {
  if (!url || typeof url !== 'string') {
    return {
      ok: false,
      data: null,
      status: 0,
      error: 'Invalid upload URL',
      isReplay: false,
      authFailed: false,
    };
  }

  const exists = await localFileExists(fileUri);
  if (!exists) {
    return {
      ok: false,
      data: null,
      status: 400,
      error: 'Selected photo file is no longer available on this device.',
      isReplay: false,
      authFailed: false,
    };
  }

  const fullUrl = buildFullUrl(url);
  const httpMethod = (method || 'POST').toUpperCase();
  const token = await getAccessToken();
  const csrfToken = await getCsrfToken();

  const headers = {};
  if (token) headers['Authorization'] = `Bearer ${token}`;
  if (csrfToken && !['GET', 'HEAD', 'OPTIONS'].includes(httpMethod)) {
    headers['X-CSRF-Token'] = csrfToken;
  }
  if (idempotencyKey) {
    headers['Idempotency-Key'] = idempotencyKey;
  }

  try {
    let response = await fetch(fullUrl, {
      method: httpMethod,
      credentials: 'omit',
      headers,
      body: buildMultipartBody(fileUri, fileName, mimeType, fieldName),
    });

    if (response.status === 401) {
      const refreshOutcome = await attemptRefreshDetailed();
      if (refreshOutcome === 'ok') {
        const newToken = await getAccessToken();
        const newCsrf = await getCsrfToken();
        if (newToken) headers['Authorization'] = `Bearer ${newToken}`;
        if (newCsrf && !['GET', 'HEAD', 'OPTIONS'].includes(httpMethod)) {
          headers['X-CSRF-Token'] = newCsrf;
        }
        response = await fetch(fullUrl, {
          method: httpMethod,
          credentials: 'omit',
          headers,
          body: buildMultipartBody(fileUri, fileName, mimeType, fieldName),
        });
        if (response.status === 401) {
          await handleUnauthorized();
          return {
            ok: false,
            data: null,
            status: 401,
            error: 'Unauthorized',
            isReplay: false,
            authFailed: true,
          };
        }
      } else if (refreshOutcome === 'unauthorized') {
        await handleUnauthorized();
        return {
          ok: false,
          data: null,
          status: 401,
          error: 'Unauthorized',
          isReplay: false,
          authFailed: true,
        };
      } else {
        return {
          ok: false,
          data: null,
          status: 0,
          error: 'Network error while refreshing session',
          isReplay: false,
          authFailed: false,
        };
      }
    }

    const data = await parseResponseBody(response);
    const replayRaw =
      response.headers?.get?.('idempotent-replay') ??
      response.headers?.get?.('Idempotent-Replay') ??
      '';
    const isReplay = String(replayRaw).toLowerCase() === 'true';

    return {
      ok: response.ok,
      data,
      status: response.status,
      error: response.ok ? null : extractErrorMessage(data),
      isReplay,
      authFailed: false,
    };
  } catch (error) {
    console.log('Multipart Upload Network Error (status 0):', error?.message || error);
    return {
      ok: false,
      data: null,
      status: 0,
      error: error?.message || 'Network request failed while uploading file.',
      isReplay: false,
      authFailed: false,
    };
  }
};
