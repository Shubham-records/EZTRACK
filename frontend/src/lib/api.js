/**
 * Global API helper with automatic 401 logout handling
 * Use this instead of raw fetch() for all authenticated API calls
 */

const rawApiUrl = process.env.NEXT_PUBLIC_API_URL || '';
const baseUrl = rawApiUrl.endsWith('/') ? rawApiUrl.slice(0, -1) : rawApiUrl;

export const getCookie = (name) => {
    const value = `; ${typeof document !== 'undefined' ? document.cookie : ''}`;
    const parts = value.split(`; ${name}=`);
    if (parts.length === 2) return parts.pop().split(';').shift();
    return null;
};

// CSRF-FIX: In cross-origin deployments (frontend on app.domain.com, backend on api.domain.com)
// the csrf_token cookie is set on the backend domain and is invisible to document.cookie on
// the frontend domain. The backend already returns csrf_token in every login/refresh JSON body.
// We persist it to sessionStorage so getCsrfToken() always finds it regardless of origin.
const CSRF_STORAGE_KEY = 'ezt_csrf_token';

export const storeCsrfToken = (token) => {
    if (!token || typeof window === 'undefined') return;
    try {
        sessionStorage.setItem(CSRF_STORAGE_KEY, token);
    } catch (_) { /* sessionStorage unavailable — fall back to cookie */ }
};

export const parseJwtPayload = (token) => {
    if (!token || typeof token !== 'string') return null;
    try {
        const part = token.split('.')[1];
        if (!part) return null;
        const base64 = part.replace(/-/g, '+').replace(/_/g, '/');
        const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
        return JSON.parse(atob(padded));
    } catch (_) {
        return null;
    }
};

/** Store access, refresh, CSRF tokens, and token expiry from an auth response. */
export const storeAuthTokens = (data) => {
    if (!data || typeof window === 'undefined') return;
    if (data.csrf_token) {
        storeCsrfToken(data.csrf_token);
    }
    if (data.access_token) {
        localStorage.setItem('ezt_access_token', data.access_token);
        const payload = parseJwtPayload(data.access_token);
        if (payload) {
            localStorage.setItem('eztracker_jwt_access_control_token', String((payload.exp || 0) * 1000));
        } else {
            localStorage.removeItem('eztracker_jwt_access_control_token');
        }
    }
    if (data.refresh_token) {
        localStorage.setItem('ezt_refresh_token', data.refresh_token);
    }
};

/** Return the userId claim from the active access token, or null for the primary owner. */
export const getSessionUserId = () => {
    if (typeof window === 'undefined') return null;
    const payload = parseJwtPayload(localStorage.getItem('ezt_access_token'));
    return payload && payload.userId ? payload.userId : null;
};

/** Return "superadmin", "gym", or null from the stored access token. */
export const getSessionRole = () => {
    if (typeof window === 'undefined') return null;
    try {
        const payload = parseJwtPayload(localStorage.getItem('ezt_access_token'));
        if (!payload) return null;
        if (payload.scope === 'superadmin') return 'superadmin';
        if (payload.scope === 'gym' || payload.gymId) return 'gym';
        return null;
    } catch (_) {
        return null;
    }
};

/** Return true when the active access token belongs to the primary owner (no userId claim). */
export const isPrimaryOwnerSession = () => {
    if (typeof window === 'undefined') return false;
    const payload = parseJwtPayload(localStorage.getItem('ezt_access_token'));
    return Boolean(payload && !payload.userId);
};

export const getCsrfToken = () => {
    // Prefer sessionStorage (works cross-origin); fall back to same-origin cookie.
    if (typeof window !== 'undefined') {
        try {
            const stored = sessionStorage.getItem(CSRF_STORAGE_KEY);
            if (stored) return stored;
        } catch (_) { /* ignore */ }
    }
    return getCookie('csrf_token');
};

export const getAuthHeaders = () => {
    // AUDIT-FIX (DATA-06): Removed X-Database-Name header — leaked internal gymId.
    // SEC-01 REVISED: Third-party cookies are blocked by modern browsers cross-origin.
    // Fall back to Authorization header.
    const headers = {
        'Content-Type': 'application/json',
    };
    if (typeof window !== 'undefined') {
        const token = localStorage.getItem('ezt_access_token');
        if (token) headers['Authorization'] = `Bearer ${token}`;
    }
    return headers;
};

const CACHED_GET_URLS = [
    '/api/settings',
    '/api/settings/pricing/member-matrix',
    '/api/settings/pricing/pt-matrix',
    '/api/terms',
    '/api/branch-details?include_logo=true'
];

const CACHE_TTL_MS = 20 * 60 * 1000;

const isCacheableUrl = (url, method) => {
    if (method.toUpperCase() !== 'GET') return false;
    return CACHED_GET_URLS.some(cachedUrl => {
        const cleanUrl = url.split('?')[0];
        const cleanCached = cachedUrl.split('?')[0];
        return cleanUrl.endsWith(cleanCached);
    });
};

const getCacheKey = (url) => {
    return `ezt_cache_${url}`;
};

export const clearSettingsCache = () => {
    if (typeof window === 'undefined') return;
    try {
        const keysToRemove = [];
        for (let i = 0; i < sessionStorage.length; i++) {
            const key = sessionStorage.key(i);
            if (key && key.startsWith('ezt_cache_')) {
                keysToRemove.push(key);
            }
        }
        keysToRemove.forEach(key => sessionStorage.removeItem(key));
    } catch (e) {
        console.error('Failed to clear settings cache', e);
    }
};

/** Clear stored tokens, settings cache, and user data from browser storage. */
export const clearClientSession = () => {
    if (typeof window === 'undefined') return;
    clearSettingsCache();
    localStorage.removeItem('ezt_access_token');
    localStorage.removeItem('ezt_refresh_token');
    localStorage.removeItem('eztracker_jwt_access_control_token');
    localStorage.removeItem('eztracker_user_data');
    try {
        sessionStorage.removeItem(CSRF_STORAGE_KEY);
        sessionStorage.removeItem('ezt_sa_token');
    } catch (_) { /* ignore */ }
};

export const handleUnauthorized = async () => {
    console.warn('Session expired or unauthorized. Logging out...');
    // Read refresh_token before clearing storage so server logout can revoke it even without cookies.
    const refreshToken = typeof window !== 'undefined'
        ? localStorage.getItem('ezt_refresh_token')
        : null;
    clearClientSession();
    try {
        await fetch(`${baseUrl}/api/auth/logout`, {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: refreshToken ? JSON.stringify({ refresh_token: refreshToken }) : undefined,
        });
    } catch (_) {
        // best-effort — proceed to redirect regardless
    }
    window.location.href = '/login';
};

let refreshPromise = null;
const REFRESH_TIMEOUT_MS = 60 * 1000;

const sendRefresh = async (refresh_token) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REFRESH_TIMEOUT_MS);
    try {
        // CSRF-FIX: Use getCsrfToken() which checks sessionStorage first so the token
        // is found even when the backend and frontend are on different origins.
        const csrfToken = getCsrfToken();
        const headers = { "Content-Type": "application/json" };
        if (csrfToken) {
            headers["X-CSRF-Token"] = csrfToken;
        }
        const res = await fetch(`${baseUrl}/api/auth/refresh`, {
            method: "POST",
            credentials: "include",
            headers,
            body: JSON.stringify({ refresh_token }),
            signal: controller.signal,
        });
        if (res.ok) {
            const data = await parseResponseBody(res);
            if (data && data.access_token) {
                storeAuthTokens(data);
                return 'ok';
            }
            return 'error';
        }
        return res.status === 401 || res.status === 403 ? 'denied' : 'error';
    } catch (e) {
        console.error('Refresh failed:', e);
        return 'error';
    } finally {
        clearTimeout(timer);
    }
};

/**
 * Refresh the session. Returns 'ok', 'denied' (the server refused the session) or
 * 'error' (no network or a server fault: the session can still be good).
 */
export const refreshSession = async () => {
    if (refreshPromise) {
        return refreshPromise;
    }

    refreshPromise = (async () => {
        try {
            const before = localStorage.getItem('ezt_refresh_token');
            if (!before) return 'denied';
            const run = async () => {
                // A different tab can have refreshed during the wait. A used token must not go again.
                const current = localStorage.getItem('ezt_refresh_token');
                if (!current) return 'denied';
                if (current !== before) return 'ok';
                return sendRefresh(current);
            };
            // Only one tab refreshes at a time.
            return typeof navigator !== 'undefined' && navigator.locks
                ? await navigator.locks.request('ezt-refresh', run)
                : await run();
        } catch (e) {
            console.error('Refresh failed:', e);
            return 'error';
        } finally {
            refreshPromise = null;
        }
    })();

    return refreshPromise;
};

export const attemptRefresh = async () => (await refreshSession()) === 'ok';

const throwIfReadOnly = (response, data) => {
    if (response.status === 423 && data && typeof data === 'object' && data.code === 'READ_ONLY') {
        const detailMsg = data.detail || data.message || 'Account is in read-only mode.';
        if (typeof window !== 'undefined') {
            if (typeof window.__eztShowToast === 'function') {
                window.__eztShowToast(detailMsg, 'error');
            }
            // Keep this message on screen: ToastContext drops other error toasts for 3 s.
            window.__eztReadOnlyToast = { message: detailMsg, until: Date.now() + 3000 };
            window.dispatchEvent(new CustomEvent('ezt-read-only', {
                detail: {
                    detail: detailMsg,
                    message: detailMsg,
                    reason: data.reason || null,
                },
            }));
        }
        const readOnlyError = new Error(detailMsg);
        readOnlyError.status = 423;
        readOnlyError.code = 'READ_ONLY';
        readOnlyError.reason = data.reason || null;
        readOnlyError.isReadOnly = true;
        throw readOnlyError;
    }
};

// Return null for 204, 205, or empty bodies; parse JSON or text otherwise.
const parseResponseBody = async (response) => {
    if (response.status === 204 || response.status === 205) {
        return null;
    }
    const text = await response.text();
    if (!text || !text.trim()) {
        return null;
    }
    const contentType = response.headers.get('content-type');
    if (contentType && contentType.includes('application/json')) {
        return JSON.parse(text);
    }
    return text;
};

/**
 * Wrapper around fetch that automatically handles:
 * - Adding auth headers
 * - 401 auto-logout
 * - JSON parsing
 * 
 * @param {string} url - API endpoint (e.g., '/api/members')
 * @param {object} options - fetch options (method, body, etc.)
 * @returns {Promise<{ok: boolean, data: any, status: number}>}
 */
export const apiFetch = async (url, options = {}) => {
    const { skipCache = false, ...fetchOptions } = options;

    // If the URL is relative, prepend the backend API URL
    // This connects the browser directly to Vercel instead of proxying through Cloudflare (which triggers bot challenges)
    const fullUrl = url.startsWith('/') ? `${baseUrl}${url}` : url;

    const headers = {
        ...getAuthHeaders(),
        ...fetchOptions.headers,
    };

    // SEC-VULN-10: Send X-CSRF-Token for state-changing requests
    const method = (fetchOptions.method || 'GET').toUpperCase();
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
        const csrfToken = getCsrfToken();
        if (csrfToken) {
            headers['X-CSRF-Token'] = csrfToken;
        }
    }

    // Cache hit logic
    const isCacheable = isCacheableUrl(fullUrl, method);
    if (isCacheable && !skipCache && typeof window !== 'undefined') {
        const cacheKey = getCacheKey(fullUrl);
        try {
            const cachedVal = sessionStorage.getItem(cacheKey);
            if (cachedVal) {
                const parsed = JSON.parse(cachedVal);
                const isNewFormat = (
                    parsed !== null &&
                    typeof parsed === 'object' &&
                    !Array.isArray(parsed) &&
                    typeof parsed.savedAt === 'number' &&
                    Number.isFinite(parsed.savedAt) &&
                    Object.prototype.hasOwnProperty.call(parsed, 'data')
                );
                // Use cache only if the entry uses the new format and is younger than 20 minutes.
                if (isNewFormat && Date.now() - parsed.savedAt < CACHE_TTL_MS) {
                    return {
                        ok: true,
                        data: parsed.data,
                        status: 200,
                    };
                }
                // Remove expired or old-format cache keys before a server load.
                sessionStorage.removeItem(cacheKey);
            }
        } catch (e) {
            console.error('Failed to read from cache', e);
            try {
                sessionStorage.removeItem(cacheKey);
            } catch (_) { /* ignore */ }
        }
    }

    try {
        let response = await fetch(fullUrl, {
            ...fetchOptions,
            headers,
            credentials: 'include', // AUDIT-FIX (DATA-05/P1-4): Send cookies for refresh/logout
        });

        // Handle 401 Unauthorized - attempt to refresh token and retry
        if (response.status === 401) {
            // Prevent infinite loop if refresh endpoint returns 401
            if (url.includes('/api/auth/refresh')) {
                handleUnauthorized();
                return { ok: false, data: null, status: 401, error: 'Unauthorized' };
            }

            const refreshed = await attemptRefresh();
            if (refreshed) {
                const newCsrfToken = getCsrfToken();
                if (newCsrfToken && !['GET', 'HEAD', 'OPTIONS'].includes(method)) {
                    headers['X-CSRF-Token'] = newCsrfToken;
                }
                
                const retryResponse = await fetch(fullUrl, {
                    ...fetchOptions,
                    headers,
                    credentials: 'include',
                });
                
                if (retryResponse.status === 401) {
                    handleUnauthorized();
                    return { ok: false, data: null, status: 401, error: 'Unauthorized' };
                }
                response = retryResponse;
            } else {
                handleUnauthorized();
                return { ok: false, data: null, status: 401, error: 'Unauthorized' };
            }
        }

        // Handle 307 redirect (trailing slash issue)
        if (response.status === 307) {
            const redirectUrl = response.headers.get('location') || url + '/';
            return apiFetch(redirectUrl, options);
        }

        // Parse JSON or text; return null for 204, 205, or empty bodies.
        const data = await parseResponseBody(response);

        // Handle 423 Locked (read-only trial/plan expiry or maintenance) — never log out
        throwIfReadOnly(response, data);

        // Cache store logic and cache clear logic
        if (response.ok) {
            if (isCacheable && data !== null && typeof window !== 'undefined') {
                const cacheKey = getCacheKey(fullUrl);
                try {
                    // Save the response with a timestamp so old signed links expire.
                    sessionStorage.setItem(cacheKey, JSON.stringify({
                        savedAt: Date.now(),
                        data,
                    }));
                } catch (e) {
                    console.error('Failed to write to cache', e);
                }
            } else if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
                clearSettingsCache();
            }
        }

        return {
            ok: response.ok,
            data,
            status: response.status,
        };
    } catch (error) {
        if (error?.isReadOnly) {
            throw error;
        }
        console.error('API Error:', error);
        return {
            ok: false,
            data: null,
            status: 0,
            error: error.message,
        };
    }
};

export const extractErrorMessage = (responseData, defaultMessage = 'An error occurred') => {
    if (!responseData) return defaultMessage;
    if (typeof responseData === 'string') return responseData;
    if (typeof responseData.detail === 'string') {
        return responseData.detail;
    }
    if (Array.isArray(responseData.detail)) {
        return responseData.detail.map(err => {
            const field = err.loc && err.loc.length > 1 ? err.loc.slice(1).join('.') : '';
            // Remove Pydantic's "Value error, " prefix from 422 messages.
            const msg = typeof err.msg === 'string' ? err.msg.replace(/^Value error, /, '') : err.msg;
            return `${field ? field + ': ' : ''}${msg}`;
        }).join(', ');
    }
    return responseData.message || responseData.error || (typeof responseData.detail === 'object' ? JSON.stringify(responseData.detail) : responseData.detail) || defaultMessage;
};

export const apiFetchBlob = async (url, { timeoutMs = 5000 } = {}) => {
    const fullUrl = url.startsWith('/') ? `${baseUrl}${url}` : url;
    const headers = getAuthHeaders();
    delete headers['Content-Type'];

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

    try {
        let response = await fetch(fullUrl, {
            method: 'GET',
            headers,
            credentials: 'include',
            signal: controller?.signal,
        });

        if (response.status === 401 && !url.includes('/api/auth/refresh')) {
            const refreshed = await attemptRefresh();
            if (refreshed) {
                const retryHeaders = getAuthHeaders();
                delete retryHeaders['Content-Type'];
                response = await fetch(fullUrl, {
                    method: 'GET',
                    headers: retryHeaders,
                    credentials: 'include',
                    signal: controller?.signal,
                });
            }
        }

        if (response.status === 307) {
            const redirectUrl = response.headers.get('location') || url + '/';
            return apiFetchBlob(redirectUrl, { timeoutMs });
        }

        if (!response.ok) {
            return { ok: false, blob: null, status: response.status };
        }
        const blob = await response.blob();
        return { ok: true, blob, status: response.status };
    } catch (_) {
        return { ok: false, blob: null, status: 0 };
    } finally {
        if (timeoutId) clearTimeout(timeoutId);
    }
};

/**
 * Convenience methods
 */
export const api = {
    get: (url, options = {}) => apiFetch(url, { ...(options || {}), method: 'GET' }),

    getBlob: (url, options) => apiFetchBlob(url, options),

    post: (url, body, headers) => apiFetch(url, {
        method: 'POST',
        body: JSON.stringify(body),
        ...(headers ? { headers } : {}),
    }),

    put: (url, body) => apiFetch(url, {
        method: 'PUT',
        body: JSON.stringify(body),
    }),

    patch: (url, body, headers) => apiFetch(url, {
        method: 'PATCH',
        body: JSON.stringify(body),
        ...(headers ? { headers } : {}),
    }),

    delete: (url) => apiFetch(url, { method: 'DELETE' }),

    extractErrorMessage,

    /**
     * Upload a file via multipart/form-data.
     * Used for image uploads (members, proteins).
     * @param {string} url - API endpoint
     * @param {File} file - The File object to upload
     * @param {string} fieldName - Form field name (default: 'file')
     * @returns {Promise<{ok, data, status}>}
     */
    uploadFile: async (url, file, fieldName = 'file') => {
        const fullUrl = url.startsWith('/') ? `${baseUrl}${url}` : url;

        const formData = new FormData();
        formData.append(fieldName, file);

        const buildHeaders = () => {
            const headers = {};
            if (typeof window !== 'undefined') {
                const token = localStorage.getItem('ezt_access_token');
                if (token) headers['Authorization'] = `Bearer ${token}`;
            }
            const csrfToken = getCsrfToken();
            if (csrfToken) {
                headers['X-CSRF-Token'] = csrfToken;
            }
            return headers;
        };

        try {
            let response = await fetch(fullUrl, {
                method: 'POST',
                headers: buildHeaders(),
                body: formData,
                credentials: 'include',
            });

            if (response.status === 401) {
                const refreshed = await attemptRefresh();
                if (refreshed) {
                    response = await fetch(fullUrl, {
                        method: 'POST',
                        headers: buildHeaders(),
                        body: formData,
                        credentials: 'include',
                    });
                }
            }

            if (response.status === 401) {
                handleUnauthorized();
                return { ok: false, data: null, status: 401, error: 'Unauthorized' };
            }

            const data = await parseResponseBody(response);

            throwIfReadOnly(response, data);

            if (response.ok) {
                clearSettingsCache();
            }

            return { ok: response.ok, data, status: response.status };
        } catch (error) {
            if (error?.isReadOnly) {
                throw error;
            }
            console.error('Upload Error:', error);
            return { ok: false, data: null, status: 0, error: error.message };
        }
    },
};

export default api;
