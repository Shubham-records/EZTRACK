import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import { emitAccessChanged } from './accessEvents';

export const STORAGE_KEYS = {
  ACCESS_TOKEN: 'ezt_access_token',
  REFRESH_TOKEN: 'ezt_refresh_token',
  JWT_CONTROL: 'eztracker_jwt_access_control_token',
  CSRF_TOKEN: 'ezt_csrf_token',
  API_BASE_URL: 'ezt_api_base_url',
  USER_DATA: 'eztracker_user_data',
};

const DEFAULT_URL =
  process.env.EXPO_PUBLIC_API_URL ||
  Platform.select({
    android: 'https://eztrack.onrender.com',
    ios: 'https://eztrack.onrender.com',
    default: 'https://eztrack.onrender.com',
  });

let currentBaseUrl = DEFAULT_URL;

export const initBaseUrl = async () => {
  try {
    const saved = await AsyncStorage.getItem(STORAGE_KEYS.API_BASE_URL);
    if (saved && !saved.includes('10.0.2.2') && !saved.includes('localhost') && !saved.includes('127.0.0.1')) {
      currentBaseUrl = saved.endsWith('/') ? saved.slice(0, -1) : saved;
    } else {
      currentBaseUrl = DEFAULT_URL;
    }
  } catch (_) {}
  return currentBaseUrl;
};

export const setBaseUrl = async (url) => {
  if (!url) return;
  const clean = url.trim().endsWith('/') ? url.trim().slice(0, -1) : url.trim();
  currentBaseUrl = clean;
  await AsyncStorage.setItem(STORAGE_KEYS.API_BASE_URL, clean);
};

export const getBaseUrl = () => currentBaseUrl;

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

const base64DecodeToString = (b64) => {
  if (typeof atob === 'function') {
    try {
      return atob(b64);
    } catch (_) {}
  }
  // Manual fallback for runtimes without atob
  let out = '';
  const clean = b64.replace(/=+$/, '');
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < clean.length; i++) {
    const idx = B64_CHARS.indexOf(clean[i]);
    if (idx === -1) continue;
    buffer = (buffer << 6) | idx;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out += String.fromCharCode((buffer >> bits) & 0xff);
    }
  }
  return out;
};

export const decodeJwtPayload = (token) => {
  try {
    if (!token || typeof token !== 'string') return null;
    const segment = token.split('.')[1];
    if (!segment) return null;
    const base64 = segment.replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (base64.length % 4)) % 4;
    const padded = base64 + '='.repeat(padLen);
    return JSON.parse(base64DecodeToString(padded));
  } catch (_) {
    return null;
  }
};

export const storeTokens = async ({ access_token, refresh_token, csrf_token }) => {
  try {
    const pairs = [];
    if (access_token) {
      pairs.push([STORAGE_KEYS.ACCESS_TOKEN, access_token]);
      const payload = decodeJwtPayload(access_token);
      if (payload) {
        pairs.push([STORAGE_KEYS.JWT_CONTROL, String((payload.exp || 0) * 1000)]);
      } else {
        pairs.push([STORAGE_KEYS.JWT_CONTROL, '1']);
      }
    }
    if (refresh_token) pairs.push([STORAGE_KEYS.REFRESH_TOKEN, refresh_token]);
    if (csrf_token) pairs.push([STORAGE_KEYS.CSRF_TOKEN, csrf_token]);
    await AsyncStorage.multiSet(pairs);
  } catch (e) {
    console.error('Failed to store tokens', e);
  }
};

export const getAccessToken = async () => {
  return await AsyncStorage.getItem(STORAGE_KEYS.ACCESS_TOKEN);
};

export const getRefreshToken = async () => {
  return await AsyncStorage.getItem(STORAGE_KEYS.REFRESH_TOKEN);
};

export const getCsrfToken = async () => {
  return await AsyncStorage.getItem(STORAGE_KEYS.CSRF_TOKEN);
};

export const KHATA_CACHE_KEY_PREFIX = 'ezt_khata_customers_';

export const clearAuthStorage = async () => {
  try {
    await AsyncStorage.multiRemove([
      STORAGE_KEYS.ACCESS_TOKEN,
      STORAGE_KEYS.REFRESH_TOKEN,
      STORAGE_KEYS.JWT_CONTROL,
      STORAGE_KEYS.CSRF_TOKEN,
      STORAGE_KEYS.USER_DATA,
      'ezt_auth_scope',
    ]);
    memoryScope = null;
  } catch (e) {
    console.error('Failed to clear auth storage', e);
  }
  // Delete all cached Khata lists. A failure here must not stop logout.
  try {
    const keys = (await AsyncStorage.getAllKeys()) || [];
    const khataKeys = keys.filter(
      (key) => typeof key === 'string' && key.startsWith(KHATA_CACHE_KEY_PREFIX)
    );
    if (khataKeys.length > 0) {
      await AsyncStorage.multiRemove(khataKeys);
    }
  } catch (e) {
    console.error('Failed to clear Khata cache', e);
  }
};

const SCOPE_CACHE_KEY = 'ezt_auth_scope';
let memoryScope = null;

/** Called by AuthContext / login so the scope survives bundle reloads even if USER_DATA is missing. */
export const rememberAuthScope = async ({ gymId, userId } = {}) => {
  if (!gymId) return;
  memoryScope = { gymId: String(gymId), userId: userId ? String(userId) : 'owner' };
  try {
    await AsyncStorage.setItem(SCOPE_CACHE_KEY, JSON.stringify(memoryScope));
  } catch (_) {}
};

export const clearRememberedAuthScope = async () => {
  memoryScope = null;
  try {
    await AsyncStorage.removeItem(SCOPE_CACHE_KEY);
  } catch (_) {}
};

export const getStoredAuthScope = async () => {
  let meta = null;
  let token = null;
  let cached = null;
  try {
    const [rawMeta, rawToken, rawCached] = await Promise.all([
      AsyncStorage.getItem(STORAGE_KEYS.USER_DATA),
      AsyncStorage.getItem(STORAGE_KEYS.ACCESS_TOKEN),
      AsyncStorage.getItem(SCOPE_CACHE_KEY),
    ]);
    token = rawToken;
    if (rawMeta) {
      try {
        meta = JSON.parse(rawMeta);
      } catch (_) {}
    }
    if (rawCached) {
      try {
        cached = JSON.parse(rawCached);
      } catch (_) {}
    }
  } catch (_) {}

  const jwt = decodeJwtPayload(token);
  const gymId =
    meta?.gym_id ?? meta?.gymId ?? jwt?.gymId ?? jwt?.sub ?? cached?.gymId ?? memoryScope?.gymId ?? null;
  if (!gymId) return null;
  // Owner tokens carry no userId -> 'owner'
  const rawUserId =
    meta?.user_id ?? meta?.userId ?? jwt?.userId ?? (jwt ? null : cached?.userId ?? memoryScope?.userId) ?? null;
  const scope = {
    gymId: String(gymId),
    userId: rawUserId && rawUserId !== 'owner' ? String(rawUserId) : 'owner',
  };
  if (!memoryScope || memoryScope.gymId !== scope.gymId || memoryScope.userId !== scope.userId) {
    rememberAuthScope(scope);
  }
  return scope;
};

// Listeners for Unauthorized (401)
const unauthorizedListeners = new Set();
export const onUnauthorized = (callback) => {
  unauthorizedListeners.add(callback);
  return () => unauthorizedListeners.delete(callback);
};

// Track whether the backend host is reachable (false when requests fail with status 0 even if NetInfo says online)
let backendReachable = true;
const reachabilityListeners = new Set();

export const isBackendReachable = () => backendReachable;

export const setBackendReachable = (reachable) => {
  const next = Boolean(reachable);
  if (backendReachable === next) return;
  backendReachable = next;
  reachabilityListeners.forEach((cb) => {
    try {
      cb(next);
    } catch (_) {}
  });
};

export const onReachabilityChange = (callback) => {
  reachabilityListeners.add(callback);
  return () => reachabilityListeners.delete(callback);
};

let probePromise = null;
/**
 * Lightweight reachability check against the backend server with a short timeout.
 * Any HTTP status (> 0) marks backend as reachable; network/timeout marks unreachable.
 */
export const probeBackendReachability = async (timeoutMs = 2500) => {
  if (probePromise) return probePromise;
  probePromise = (async () => {
    let timeoutId;
    const controller = new AbortController();
    try {
      const token = await getAccessToken();
      const headers = token ? { Authorization: `Bearer ${token}` } : {};
      timeoutId = setTimeout(() => controller.abort(), timeoutMs);
      const res = await fetch(buildFullUrl('/'), {
        method: 'GET',
        credentials: 'omit',
        headers,
        signal: controller.signal,
      });
      const reachable = Boolean(res && res.status > 0);
      setBackendReachable(reachable);
      return reachable;
    } catch (_) {
      setBackendReachable(false);
      return false;
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      probePromise = null;
    }
  })();
  return probePromise;
};

export const logoutRequest = async ({
  token: passedToken,
  refreshToken: passedRefreshToken,
} = {}) => {
  let timeoutId;
  try {
    const [token, refreshToken] =
      passedToken !== undefined || passedRefreshToken !== undefined
        ? [passedToken, passedRefreshToken]
        : await Promise.all([getAccessToken(), getRefreshToken()]);
    if (!token && !refreshToken) return;
    const headers = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const controller = new AbortController();
    timeoutId = setTimeout(() => controller.abort(), 5000);
    const fetchOpts = {
      method: 'POST',
      credentials: 'omit',
      headers,
      signal: controller.signal,
    };
    if (refreshToken) {
      headers['Content-Type'] = 'application/json';
      fetchOpts.body = JSON.stringify({ refresh_token: refreshToken });
    }
    await fetch(`${currentBaseUrl}/api/auth/logout`, fetchOpts);
  } catch (_) {
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
};

export const handleUnauthorized = async () => {
  console.warn('Session expired or unauthorized. Logging out...');
  const [token, refreshToken] = await Promise.all([
    getAccessToken(),
    getRefreshToken(),
  ]);
  await clearAuthStorage();
  unauthorizedListeners.forEach((cb) => cb());
  logoutRequest({ token, refreshToken });
};

// Token refresh mutex returning 'ok' | 'unauthorized' | 'network_error'
let refreshDetailedPromise = null;
export const attemptRefreshDetailed = async () => {
  if (refreshDetailedPromise) return refreshDetailedPromise;

  refreshDetailedPromise = (async () => {
    try {
      const refreshToken = await getRefreshToken();
      if (!refreshToken) return 'unauthorized';

      const csrfToken = await getCsrfToken();
      const headers = { 'Content-Type': 'application/json' };
      if (csrfToken) headers['X-CSRF-Token'] = csrfToken;

      const res = await fetch(`${currentBaseUrl}/api/auth/refresh`, {
        method: 'POST',
        credentials: 'omit',
        headers,
        body: JSON.stringify({ refresh_token: refreshToken }),
      });

      if (res.ok) {
        const data = await res.json();
        if (data.access_token) {
          await storeTokens({
            access_token: data.access_token,
            refresh_token: data.refresh_token,
            csrf_token: data.csrf_token,
          });
          return 'ok';
        }
      }
      if (res.status === 401 || res.status === 403 || res.status === 422) {
        return 'unauthorized';
      }
      return 'network_error';
    } catch (e) {
      console.error('Refresh token failed:', e);
      return 'network_error';
    } finally {
      refreshDetailedPromise = null;
    }
  })();

  return refreshDetailedPromise;
};

export const attemptRefresh = async () => {
  const result = await attemptRefreshDetailed();
  return result === 'ok';
};

export const extractErrorMessage = (responseData, defaultMessage = 'An error occurred') => {
  if (!responseData) return defaultMessage;
  if (typeof responseData === 'string') {
    const trimmed = responseData.trim();
    return trimmed || defaultMessage;
  }
  if (typeof responseData.detail === 'string') {
    const trimmed = responseData.detail.trim();
    if (trimmed) return trimmed;
  }
  if (Array.isArray(responseData.detail)) {
    const joined = responseData.detail
      .map((err) => {
        if (!err) return '';
        if (typeof err === 'string') return err.trim();
        const field = err.loc && err.loc.length > 1 ? err.loc.slice(1).join('.') : '';
        // Remove the Pydantic "Value error, " prefix from 422 messages.
        const msg = typeof err.msg === 'string' ? err.msg.replace(/^Value error, /, '') : err.msg;
        return `${field ? field + ': ' : ''}${msg || JSON.stringify(err)}`;
      })
      .filter(Boolean)
      .join(', ');
    if (joined) return joined;
  }
  const fallbackObjDetail =
    responseData.detail &&
    typeof responseData.detail === 'object' &&
    !Array.isArray(responseData.detail)
      ? JSON.stringify(responseData.detail)
      : '';
  const candidate =
    responseData.message ||
    responseData.error ||
    responseData.msg ||
    fallbackObjDetail;
  if (typeof candidate === 'string') {
    return candidate.trim() || defaultMessage;
  }
  return candidate || defaultMessage;
};

export const parseResponseBody = async (response) => {
  if (response.status === 204 || response.status === 205) {
    return null;
  }
  const contentLength = response.headers?.get?.('content-length');
  if (contentLength === '0') {
    return null;
  }

  const text = await response.text();
  if (!text || !text.trim()) {
    return null;
  }

  const contentType = response.headers?.get?.('content-type') || '';
  if (contentType.includes('application/json')) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

const isReadOnlyBody = (data) =>
  Boolean(data && typeof data === 'object' && (data.code === 'READ_ONLY' || data.detail?.code === 'READ_ONLY'));

const readOnlyMessage = (data) => {
  if (typeof data?.detail === 'string' && data.detail.trim()) return data.detail.trim();
  if (typeof data?.detail?.message === 'string' && data.detail.message.trim()) return data.detail.message.trim();
  if (typeof data?.message === 'string' && data.message.trim()) return data.message.trim();
  return 'Your account is read-only.';
};

export const buildFullUrl = (url) => {
  const cleanUrl = url.trim();
  return cleanUrl.startsWith('http')
    ? cleanUrl
    : `${currentBaseUrl}${cleanUrl.startsWith('/') ? '' : '/'}${cleanUrl}`;
};

/**
 * Execute an authenticated JSON/HTTP request without offline queueing.
 * Handles 401 token refresh once and surfaces Idempotent-Replay header.
 */
export const sendNetworkRequest = async (url, options = {}) => {
  if (!url || typeof url !== 'string') {
    return {
      ok: false,
      data: null,
      status: 0,
      error: 'Invalid API URL',
      isReplay: false,
      authFailed: false,
    };
  }

  const fullUrl = buildFullUrl(url);
  const token = await getAccessToken();
  const csrfToken = await getCsrfToken();

  const headers = {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...options.headers,
  };

  const method = (options.method || 'GET').toUpperCase();
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && csrfToken) {
    headers['X-CSRF-Token'] = csrfToken;
  }

  const { timeoutMs, ...fetchOptions } = options;
  let timeoutId = null;
  let timeoutController = null;
  if (timeoutMs && !fetchOptions.signal && typeof AbortController !== 'undefined') {
    timeoutController = new AbortController();
    fetchOptions.signal = timeoutController.signal;
    timeoutId = setTimeout(() => timeoutController.abort(), timeoutMs);
  }

  try {
    let response = await fetch(fullUrl, {
      ...fetchOptions,
      method,
      credentials: 'omit',
      headers,
    });
    if (timeoutId) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }

    if (response.status > 0) {
      setBackendReachable(true);
    }

    if (response.status === 401) {
      if (url.includes('/api/auth/refresh')) {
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

      const refreshOutcome = await attemptRefreshDetailed();
      if (refreshOutcome === 'ok') {
        const newToken = await getAccessToken();
        const newCsrf = await getCsrfToken();
        headers['Authorization'] = `Bearer ${newToken}`;
        if (newCsrf && !['GET', 'HEAD', 'OPTIONS'].includes(method)) {
          headers['X-CSRF-Token'] = newCsrf;
        }

        const retryResponse = await fetch(fullUrl, {
          ...fetchOptions,
          method,
          credentials: 'omit',
          headers,
        });

        if (retryResponse.status > 0) {
          setBackendReachable(true);
        }

        if (retryResponse.status === 401) {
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
        response = retryResponse;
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
        // Network error while refreshing token — do not wipe session or outbox
        setBackendReachable(false);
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

    let errorMessage = response.ok ? null : extractErrorMessage(data);
    if (response.status === 423 && isReadOnlyBody(data)) {
      errorMessage = readOnlyMessage(data) || errorMessage;
      emitAccessChanged();
    }

    return {
      ok: response.ok,
      data,
      status: response.status,
      error: errorMessage,
      isReplay,
      authFailed: false,
    };
  } catch (error) {
    // Expected when offline: do not raise a red LogBox for network failures
    if (timeoutId) clearTimeout(timeoutId);
    setBackendReachable(false);
    console.log('API Network Error (status 0):', error?.message || error);
    return {
      ok: false,
      data: null,
      status: 0,
      error: error.message || 'Network request failed. Check server connection.',
      isReplay: false,
      authFailed: false,
    };
  }
};
