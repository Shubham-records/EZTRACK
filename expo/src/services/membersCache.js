import AsyncStorage from '@react-native-async-storage/async-storage';
import { api } from './api';
import { getStoredAuthScope } from './httpClient';

const REFRESH_TTL_MS = 5 * 60 * 1000;
const PAGE_SIZE = 500;
const MAX_PAGES = 40;

let inFlightRefresh = null;

// Scoped by gym AND user so a different login never sees another account's list.
const resolveKey = async (scopeArg = null) => {
  const scope = scopeArg?.gymId
    ? { gymId: String(scopeArg.gymId), userId: scopeArg.userId ? String(scopeArg.userId) : 'owner' }
    : await getStoredAuthScope();
  if (!scope?.gymId) return null;
  return `ezt_members_list_${scope.gymId}_${scope.userId || 'owner'}`;
};

/** Persist the cached members list. Returns false if skipped or storage fails. */
export const saveMembersCache = async (list, scopeArg = null) => {
  try {
    const key = await resolveKey(scopeArg);
    if (!key || !Array.isArray(list)) return false;
    await AsyncStorage.setItem(key, JSON.stringify({ savedAt: new Date().toISOString(), list }));
    return true;
  } catch (_) {
    return false;
  }
};

/**
 * Fetch all members across pages (page_size=500, hard stop at 40 pages) and
 * save the full list in one write. Skips if saved within 5 minutes unless force.
 */
export const refreshAllMembersCache = (scopeArg = null, options = {}) => {
  if (inFlightRefresh) return inFlightRefresh;
  const force = typeof options === 'boolean' ? options : Boolean(options?.force);

  inFlightRefresh = (async () => {
    try {
      const key = await resolveKey(scopeArg);
      if (!key) return false;

      if (!force) {
        const existing = await loadMembersCache(scopeArg);
        if (existing?.savedAt) {
          const elapsed = Date.now() - new Date(existing.savedAt).getTime();
          if (!Number.isNaN(elapsed) && elapsed >= 0 && elapsed < REFRESH_TTL_MS) {
            return false;
          }
        }
      }

      const all = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const res = await api.get(`/api/members/?page=${page}&page_size=${PAGE_SIZE}`);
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

        if (hasMore === false) break;
        if (total !== null && all.length >= total) break;
        if (pageItems.length === 0) break;
        if (hasMore === undefined && total === null && pageItems.length < PAGE_SIZE) break;
      }

      const latestKey = await resolveKey(scopeArg);
      if (!latestKey || latestKey !== key) return false;

      return await saveMembersCache(all, scopeArg);
    } catch (_) {
      return false;
    } finally {
      inFlightRefresh = null;
    }
  })();

  return inFlightRefresh;
};

/** Returns { savedAt, list } or null. */
export const loadMembersCache = async (scopeArg = null) => {
  try {
    const key = await resolveKey(scopeArg);
    if (!key) return null;
    const raw = await AsyncStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed?.list) ? parsed : null;
  } catch (_) {
    return null;
  }
};

export const filterMembers = (list, term) => {
  const t = (term || '').trim().toLowerCase();
  if (!t) return list;
  return list.filter((m) =>
    [m.Name, m.Mobile, m.MembershipReceiptnumber].some((v) =>
      String(v || '').toLowerCase().includes(t)
    )
  );
};
