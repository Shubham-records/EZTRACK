'use client';

import { useEffect } from 'react';
import { attemptRefresh, getCsrfToken } from '@/lib/api';

/**
 * Global fetch interceptor for Cloudflare Pages.
 * Prevents requests from going through Next.js proxy (/api/*) which triggers WAF bot checks.
 * Modifies any relative /api/ request to go directly from the browser to the backend.
 */
export default function FetchInterceptor() {
  useEffect(() => {
    if (typeof window === 'undefined') return;
    
    // Only apply once
    if (window.__eztrack_fetch_intercepted) return;
    window.__eztrack_fetch_intercepted = true;

    const originalFetch = window.fetch;
    const rawBackendUrl = process.env.NEXT_PUBLIC_API_URL || '';
    const backendUrl = rawBackendUrl.endsWith('/') ? rawBackendUrl.slice(0, -1) : rawBackendUrl;

    window.fetch = async function (resource, config = {}) {
      const resourceUrl =
        typeof resource === 'string'
          ? resource
          : resource instanceof URL
            ? resource.href
            : resource instanceof Request
              ? resource.url
              : '';
      const isSuperadminRequest =
        config.credentials === 'omit' || resourceUrl.includes('/api/superadmin');

      if (!isSuperadminRequest) {
        // DATA-05 / P1-4: Force cookies on all gym-app backend requests
        config.credentials = 'include';

        // SEC-VULN-10: Automatically inject X-CSRF-Token for state-changing requests
        const method = (config.method || 'GET').toUpperCase();
        if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
          const csrfToken = getCsrfToken();
          if (csrfToken) {
            config.headers = {
              ...config.headers,
              'X-CSRF-Token': csrfToken
            };
          }
        }
      }
      
      const getResponse = async () => {
        if (typeof resource === 'string' && resource.startsWith('/api/')) {
          return originalFetch(backendUrl + resource, config);
        } 
        
        if (resource instanceof URL && resource.pathname.startsWith('/api/') && resource.host === window.location.host) {
          return originalFetch(backendUrl + resource.pathname + resource.search, config);
        }
        
        if (resource instanceof Request) {
           try {
             const urlObj = new URL(resource.url, window.location.origin);
             if (urlObj.host === window.location.host && urlObj.pathname.startsWith('/api/')) {
                 const newReq = new Request(backendUrl + urlObj.pathname + urlObj.search, resource);
                 return originalFetch(newReq, config);
             }
           } catch (e) {}
        }
        
        return originalFetch(resource, config);
      };

      const response = await getResponse();

      // The CSRF token lives in sessionStorage, which a new tab or a browser restart clears
      // while the login in localStorage stays. Then each write gets 403 "CSRF token ...".
      // Refresh the session once (this stores a new CSRF token) and send the request again.
      const method = (config.method || 'GET').toUpperCase();
      const canRetry =
        !isSuperadminRequest &&
        !config.__csrfRetried &&
        !(resource instanceof Request) &&
        !resourceUrl.includes('/api/auth/') &&
        !['GET', 'HEAD', 'OPTIONS'].includes(method);
      if (response.status === 403 && canRetry) {
        let detail = '';
        try {
          detail = (await response.clone().json())?.detail || '';
        } catch (_) { /* not JSON */ }
        if (typeof detail === 'string' && detail.startsWith('CSRF token')) {
          const refreshed = await attemptRefresh();
          if (refreshed) {
            // The refresh rotated the access token; the new CSRF token is bound to it.
            const headers = new Headers(config.headers || {});
            const newToken = localStorage.getItem('ezt_access_token');
            if (newToken && headers.has('Authorization')) {
              headers.set('Authorization', `Bearer ${newToken}`);
            }
            headers.delete('X-CSRF-Token'); // the next pass adds the new token
            // Pass a plain object: the first pass spreads config.headers, and a Headers instance spreads to {}.
            return window.fetch(resource, { ...config, headers: Object.fromEntries(headers.entries()), __csrfRetried: true });
          }
        }
      }
      return response;
    };
  }, []);

  return null;
}
