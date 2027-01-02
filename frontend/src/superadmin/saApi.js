/**
 * Superadmin API helper.
 * Uses the shared access token. Sends no cookies, unless a call asks for it.
 */
import {
  getSessionRole,
  handleUnauthorized,
  parseJwtPayload,
  refreshSession,
} from '@/lib/api';

const rawApiUrl = process.env.NEXT_PUBLIC_API_URL || '';
const baseUrl = rawApiUrl.endsWith('/') ? rawApiUrl.slice(0, -1) : rawApiUrl;
const REFRESH_WINDOW_MS = 60 * 1000;

function removeLegacySaToken() {
  if (typeof window === 'undefined') return;
  try {
    sessionStorage.removeItem('ezt_sa_token');
  } catch {
    // ignore
  }
}

function getSharedAccessToken() {
  if (typeof window === 'undefined') return null;
  try {
    return localStorage.getItem('ezt_access_token');
  } catch {
    return null;
  }
}

function hasLessThanOneMinuteLeft(token) {
  const payload = parseJwtPayload(token);
  if (!payload || typeof payload.exp !== 'number') return false;
  return payload.exp * 1000 - Date.now() < REFRESH_WINDOW_MS;
}

function redirectNonSuperadmin(role) {
  if (typeof window !== 'undefined') {
    window.location.href = role === 'gym' ? '/webapp' : '/login';
  }
  const err = new Error('Unauthorized');
  err.status = 401;
  err.data = null;
  return err;
}

export function extractSaErrorDetail(data, fallback = 'Request failed') {
  if (!data) return fallback;
  if (typeof data === 'string') return data;
  if (typeof data.detail === 'string') return data.detail;
  if (Array.isArray(data.detail)) {
    const msgs = data.detail.map((err) => {
      if (typeof err === 'string') return err;
      const loc = Array.isArray(err?.loc) ? err.loc.slice(1).join('.') : '';
      return loc ? `${loc}: ${err?.msg || 'Invalid value'}` : (err?.msg || JSON.stringify(err));
    });
    return msgs.filter(Boolean).join(', ') || fallback;
  }
  if (data.detail && typeof data.detail === 'object') {
    return JSON.stringify(data.detail);
  }
  return data.message || data.error || fallback;
}

/**
 * Fetch wrapper for /api/superadmin/* endpoints.
 * Sends Authorization Bearer header + JSON body with credentials: 'omit'.
 * Refreshes once when under 1 minute remains or on 401, then retries once.
 * Calls handleUnauthorized only when the server refuses the session, not on a network fault.
 * credentials: 'include' is for calls that set new session cookies (change password).
 */
export async function saFetch(
  path,
  { method = 'GET', body, credentials = 'omit' } = {},
  _state = { refreshed: false, redirects: 0 }
) {
  removeLegacySaToken();

  const role = getSessionRole();
  if (role !== 'superadmin') {
    throw redirectNonSuperadmin(role);
  }

  let didRefresh = _state.refreshed;
  let token = getSharedAccessToken();
  if (!token) {
    throw redirectNonSuperadmin(null);
  }

  if (!didRefresh && hasLessThanOneMinuteLeft(token)) {
    const result = await refreshSession();
    // After a network fault, use the old token. The 401 rule below decides.
    didRefresh = result === 'ok';
    if (result === 'denied' || getSessionRole() !== 'superadmin') {
      await handleUnauthorized();
      const err = new Error('Unauthorized');
      err.status = 401;
      err.data = null;
      throw err;
    }
    token = getSharedAccessToken();
  }

  const fullUrl = path.startsWith('/') ? `${baseUrl}${path}` : path;
  const upperMethod = method.toUpperCase();

  const headers = {
    'Content-Type': 'application/json',
  };
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const fetchOptions = {
    method: upperMethod,
    headers,
    credentials,
  };

  if (body !== undefined && body !== null && !['GET', 'HEAD'].includes(upperMethod)) {
    fetchOptions.body = typeof body === 'string' ? body : JSON.stringify(body);
  }

  const response = await fetch(fullUrl, fetchOptions);

  if (response.status === 307 && _state.redirects < 3) {
    const redirectUrl = response.headers.get('location') || `${path}/`;
    return saFetch(
      redirectUrl,
      { method, body, credentials },
      { refreshed: didRefresh, redirects: _state.redirects + 1 }
    );
  }

  let data = null;
  if (response.status !== 204) {
    const contentType = response.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      try {
        data = await response.json();
      } catch {
        data = null;
      }
    } else {
      const text = await response.text();
      data = text ? { detail: text } : null;
    }
  }

  if (response.status === 401) {
    if (!didRefresh) {
      const result = await refreshSession();
      if (result === 'ok' && getSessionRole() === 'superadmin') {
        return saFetch(
          path,
          { method, body, credentials },
          { refreshed: true, redirects: _state.redirects }
        );
      }
      if (result === 'error') {
        const err = new Error('No answer from the server. Try again.');
        err.status = 503;
        err.data = null;
        throw err;
      }
    }
    await handleUnauthorized();
    const err = new Error(extractSaErrorDetail(data, 'Unauthorized'));
    err.status = 401;
    err.data = data;
    throw err;
  }

  if (!response.ok) {
    const err = new Error(extractSaErrorDetail(data, `Request failed (${response.status})`));
    err.status = response.status;
    err.data = data;
    throw err;
  }

  return data;
}
