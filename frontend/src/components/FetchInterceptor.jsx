'use client';

import { useEffect } from 'react';
import { getCookie } from '@/lib/api';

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
      // DATA-05 / P1-4: Force cookies on all backend requests
      config.credentials = 'include';

      // SEC-VULN-10: Automatically inject X-CSRF-Token for state-changing requests
      const method = (config.method || 'GET').toUpperCase();
      if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
        const csrfToken = getCookie('csrf_token');
        if (csrfToken) {
          config.headers = {
            ...config.headers,
            'X-CSRF-Token': csrfToken
          };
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

      try {
        const contentType = response.headers.get('content-type');
        if (contentType && contentType.includes('application/json')) {
          const clone = response.clone();
          const data = await clone.json();
          if (data && data.csrf_token) {
            document.cookie = `csrf_token=${data.csrf_token}; path=/; max-age=604800; SameSite=Lax; Secure`;
          }
        }
      } catch (e) {
        // Safe fail-silent
      }

      return response;
    };
  }, []);

  return null;
}
