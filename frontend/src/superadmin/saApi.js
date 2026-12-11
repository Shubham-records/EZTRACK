/**
 * Superadmin API helper — strictly Bearer-token isolated from gym auth.
 * Never uses cookies, CSRF tokens, or gym-app 401 refresh/logout handlers.
 */

const rawApiUrl = process.env.NEXT_PUBLIC_API_URL || '';
const baseUrl = rawApiUrl.endsWith('/') ? rawApiUrl.slice(0, -1) : rawApiUrl;

export const SA_TOKEN_KEY = 'ezt_sa_token';

export function getSaToken() {
  if (typeof window === 'undefined') return null;
  try {
    return sessionStorage.getItem(SA_TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setSaToken(token) {
  if (typeof window === 'undefined') return;
  try {
    if (token) {
      sessionStorage.setItem(SA_TOKEN_KEY, token);
    }
  } catch {
    // sessionStorage unavailable
  }
}

export function clearSaToken() {
  if (typeof window === 'undefined') return;
  try {
    sessionStorage.removeItem(SA_TOKEN_KEY);
  } catch {
    // ignore
  }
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
 * On 401: clears token and redirects to /superadmin/login (except on login itself).
 * Returns parsed JSON or throws Error with detail message (and .status / .data).
 */
export async function saFetch(path, { method = 'GET', body } = {}) {
  const fullUrl = path.startsWith('/') ? `${baseUrl}${path}` : path;
  const upperMethod = method.toUpperCase();

  const headers = {
    'Content-Type': 'application/json',
  };
  const token = getSaToken();
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const fetchOptions = {
    method: upperMethod,
    headers,
    credentials: 'omit',
  };

  if (body !== undefined && body !== null && !['GET', 'HEAD'].includes(upperMethod)) {
    fetchOptions.body = typeof body === 'string' ? body : JSON.stringify(body);
  }

  const response = await fetch(fullUrl, fetchOptions);

  if (response.status === 307) {
    const redirectUrl = response.headers.get('location') || `${path}/`;
    return saFetch(redirectUrl, { method, body });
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
    clearSaToken();
    const isLoginCall = path.includes('/api/superadmin/login');
    if (
      typeof window !== 'undefined' &&
      !isLoginCall &&
      window.location.pathname !== '/superadmin/login'
    ) {
      window.location.href = '/superadmin/login';
    }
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
