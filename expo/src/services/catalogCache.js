import AsyncStorage from '@react-native-async-storage/async-storage';
import { api } from './api';
import { getStoredAuthScope } from './httpClient';

const REFRESH_TTL_MS = 5 * 60 * 1000;
const PAGE_SIZE = 200;
const MAX_PAGES = 40;

let inFlightRefresh = null;

const keyFor = (gymId) => `ezt_catalog_proteins_${gymId}`;

const resolveGymId = async (gymId) => {
  if (gymId) return String(gymId);
  const scope = await getStoredAuthScope();
  return scope?.gymId || null;
};

/** Persist the last successful supplements list (includes prices & stock) per gym. */
export const saveProductsCache = async (list, gymId = null) => {
  try {
    const gid = await resolveGymId(gymId);
    if (!gid || !Array.isArray(list)) return false;
    await AsyncStorage.setItem(
      keyFor(gid),
      JSON.stringify({ savedAt: new Date().toISOString(), list })
    );
    return true;
  } catch (_) {
    return false;
  }
};

/**
 * Fetch all supplements across pages (page_size=200, hard stop at 40 pages) and
 * save the full list in one write. Skips if saved within 5 minutes unless force.
 */
export const refreshAllProductsCache = (gymId = null, options = {}) => {
  if (inFlightRefresh) return inFlightRefresh;
  const force = typeof options === 'boolean' ? options : Boolean(options?.force);

  inFlightRefresh = (async () => {
    try {
      const gid = await resolveGymId(gymId);
      if (!gid) return false;

      if (!force) {
        const existing = await loadProductsCache(gid);
        if (existing?.savedAt) {
          const elapsed = Date.now() - new Date(existing.savedAt).getTime();
          if (!Number.isNaN(elapsed) && elapsed >= 0 && elapsed < REFRESH_TTL_MS) {
            return false;
          }
        }
      }

      const all = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const res = await api.get(`/api/proteins/?page=${page}&page_size=${PAGE_SIZE}`);
        if (!res.ok || !res.data) {
          return false;
        }
        const pageItems = Array.isArray(res.data) ? res.data : res.data.data;
        if (!Array.isArray(pageItems)) {
          return false;
        }
        all.push(...pageItems);

        if (Array.isArray(res.data)) break;

        const hasMore = res.data.hasMore;
        const total = typeof res.data.total === 'number' ? res.data.total : null;
        const totalPages = typeof res.data.totalPages === 'number' ? res.data.totalPages : null;

        if (hasMore === false) break;
        if (total !== null && all.length >= total) break;
        if (totalPages !== null && page >= totalPages) break;
        if (pageItems.length === 0) break;
        if (hasMore === undefined && total === null && totalPages === null && pageItems.length < PAGE_SIZE) break;
      }

      const latestGid = await resolveGymId(gymId);
      if (!latestGid || latestGid !== gid) return false;

      return await saveProductsCache(all, gid);
    } catch (_) {
      return false;
    } finally {
      inFlightRefresh = null;
    }
  })();

  return inFlightRefresh;
};

/** Returns the cached list ([] if none) for this gym. */
export const loadProductsCache = async (gymId = null) => {
  try {
    const gid = await resolveGymId(gymId);
    if (!gid) return null;
    const raw = await AsyncStorage.getItem(keyFor(gid));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed?.list) ? parsed : null;
  } catch (_) {
    return null;
  }
};

export const filterProducts = (list, term) => {
  const t = (term || '').trim().toLowerCase();
  if (!t) return list;
  return list.filter((p) =>
    [p.Brand, p.ProductName, p.Flavour].some((v) => String(v || '').toLowerCase().includes(t))
  );
};
