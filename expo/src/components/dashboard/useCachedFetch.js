import { useState, useEffect, useCallback, useRef } from 'react';
import { api } from '../../services/api';
import { saveFinanceCache, loadFinanceCache } from '../../services/financeCache';

/**
 * GET `url` (null = skip), cache the response per gym under `cacheName`, and
 * fall back to the cached copy when offline. Returns { data, loading, savedAt, reload }.
 */
export default function useCachedFetch({ url, cacheName, gymId, pollMs }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [savedAt, setSavedAt] = useState(null);
  const seq = useRef(0);

  const load = useCallback(async () => {
    if (!url) return;
    const my = ++seq.current;
    try {
      const res = await api.get(url);
      if (my !== seq.current) return;
      if (res.ok && res.data !== undefined && res.data !== null) {
        setData(res.data);
        setSavedAt(null);
        saveFinanceCache(cacheName, res.data, gymId);
        return;
      }
      throw new Error('unavailable');
    } catch (_) {
      const cached = await loadFinanceCache(cacheName, gymId);
      if (my !== seq.current) return;
      if (cached?.data !== undefined) {
        setData(cached.data);
        setSavedAt(cached.savedAt);
      }
    } finally {
      if (my === seq.current) setLoading(false);
    }
  }, [url, cacheName, gymId]);

  useEffect(() => {
    setLoading(true);
    load();
    if (!pollMs) return undefined;
    const t = setInterval(load, pollMs);
    return () => clearInterval(t);
  }, [load, pollMs]);

  return { data, loading, savedAt, reload: load };
}
