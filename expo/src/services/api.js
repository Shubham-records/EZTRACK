import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';

// Keys for AsyncStorage
export const STORAGE_KEYS = {
  ACCESS_TOKEN: 'ezt_access_token',
  REFRESH_TOKEN: 'ezt_refresh_token',
  JWT_CONTROL: 'eztracker_jwt_access_control_token',
  CSRF_TOKEN: 'ezt_csrf_token',
  API_BASE_URL: 'ezt_api_base_url',
  USER_DATA: 'eztracker_user_data',
};

// Default Backend URL based on platform or environment variable
const DEFAULT_URL =
  process.env.EXPO_PUBLIC_API_URL ||
  Platform.select({
    android: 'https://eztrack.onrender.com',
    ios: 'https://eztrack.onrender.com',
    default: 'https://eztrack.onrender.com',
  });

let currentBaseUrl = DEFAULT_URL;

// Initialize base URL from AsyncStorage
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

// Token helpers
export const storeTokens = async ({ access_token, refresh_token, csrf_token }) => {
  try {
    const pairs = [];
    if (access_token) {
      pairs.push([STORAGE_KEYS.ACCESS_TOKEN, access_token]);
      try {
        const payload = JSON.parse(atob(access_token.split('.')[1]));
        pairs.push([STORAGE_KEYS.JWT_CONTROL, String((payload.exp || 0) * 1000)]);
      } catch (_) {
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

export const clearAuthStorage = async () => {
  try {
    await AsyncStorage.multiRemove([
      STORAGE_KEYS.ACCESS_TOKEN,
      STORAGE_KEYS.REFRESH_TOKEN,
      STORAGE_KEYS.JWT_CONTROL,
      STORAGE_KEYS.CSRF_TOKEN,
      STORAGE_KEYS.USER_DATA,
    ]);
  } catch (e) {
    console.error('Failed to clear auth storage', e);
  }
};

// Listeners for Unauthorized (401)
const unauthorizedListeners = new Set();
export const onUnauthorized = (callback) => {
  unauthorizedListeners.add(callback);
  return () => unauthorizedListeners.delete(callback);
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

// Token refresh mutex
let refreshPromise = null;
export const attemptRefresh = async () => {
  if (refreshPromise) return refreshPromise;

  refreshPromise = (async () => {
    try {
      const refreshToken = await getRefreshToken();
      if (!refreshToken) return false;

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
          return true;
        }
      }
      return false;
    } catch (e) {
      console.error('Refresh token failed:', e);
      return false;
    } finally {
      refreshPromise = null;
    }
  })();

  return refreshPromise;
};

export const extractErrorMessage = (responseData, defaultMessage = 'An error occurred') => {
  if (!responseData) return defaultMessage;
  if (typeof responseData === 'string') return responseData;
  if (typeof responseData.detail === 'string') {
    return responseData.detail;
  }
  if (Array.isArray(responseData.detail)) {
    return responseData.detail
      .map((err) => {
        const field = err.loc && err.loc.length > 1 ? err.loc.slice(1).join('.') : '';
        return `${field ? field + ': ' : ''}${err.msg || JSON.stringify(err)}`;
      })
      .join(', ');
  }
  return (
    responseData.message ||
    responseData.error ||
    (typeof responseData.detail === 'object' ? JSON.stringify(responseData.detail) : responseData.detail) ||
    defaultMessage
  );
};

const parseResponseBody = async (response) => {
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
  return text;
};

/**
 * Universal apiFetch wrapper for React Native / Expo
 */
export const apiFetch = async (url, options = {}) => {
  if (!url || typeof url !== 'string') {
    return { ok: false, data: null, status: 0, error: 'Invalid API URL' };
  }
  const cleanUrl = url.trim();
  const fullUrl = cleanUrl.startsWith('http')
    ? cleanUrl
    : `${currentBaseUrl}${cleanUrl.startsWith('/') ? '' : '/'}${cleanUrl}`;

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

  try {
    let response = await fetch(fullUrl, {
      ...options,
      credentials: 'omit',
      headers,
    });

    if (response.status === 401) {
      if (url.includes('/api/auth/refresh')) {
        await handleUnauthorized();
        return { ok: false, data: null, status: 401, error: 'Unauthorized' };
      }

      const refreshed = await attemptRefresh();
      if (refreshed) {
        const newToken = await getAccessToken();
        const newCsrf = await getCsrfToken();
        headers['Authorization'] = `Bearer ${newToken}`;
        if (newCsrf && !['GET', 'HEAD', 'OPTIONS'].includes(method)) {
          headers['X-CSRF-Token'] = newCsrf;
        }

        const retryResponse = await fetch(fullUrl, {
          ...options,
          credentials: 'omit',
          headers,
        });

        if (retryResponse.status === 401) {
          await handleUnauthorized();
          return { ok: false, data: null, status: 401, error: 'Unauthorized' };
        }
        response = retryResponse;
      } else {
        await handleUnauthorized();
        return { ok: false, data: null, status: 401, error: 'Unauthorized' };
      }
    }

    const data = await parseResponseBody(response);

    return {
      ok: response.ok,
      data,
      status: response.status,
      error: response.ok ? null : extractErrorMessage(data),
    };
  } catch (error) {
    console.error('API Network Error:', error);
    return {
      ok: false,
      data: null,
      status: 0,
      error: error.message || 'Network request failed. Check server connection.',
    };
  }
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
   * Upload a file (e.g. member avatar, receipt, or protein image) in React Native
   */
  uploadFile: async (url, fileUri, fileName = 'upload.jpg', mimeType = 'image/jpeg', fieldName = 'file') => {
    const fullUrl = url.startsWith('http') ? url : `${currentBaseUrl}${url.startsWith('/') ? '' : '/'}${url}`;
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
