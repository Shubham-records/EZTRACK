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
    [m.Name, m.Mobile, m.Whatsapp, m.MembershipReceiptnumber].some((v) =>
      String(v || '').toLowerCase().includes(t)
    )
  );
};

export const getCachedMemberById = async (id, scopeArg = null) => {
  if (!id) return null;
  const cached = await loadMembersCache(scopeArg);
  if (!cached?.list) return null;
  return cached.list.find((m) => String(m.id || m._id) === String(id)) || null;
};

export const upsertMemberInCache = async (member, scopeArg = null) => {
  if (!member) return false;
  const id = member.id || member._id;
  if (!id) return false;
  const cached = await loadMembersCache(scopeArg);
  const currentList = Array.isArray(cached?.list) ? cached.list : [];
  const idx = currentList.findIndex((m) => String(m.id || m._id) === String(id));
  const nextList =
    idx >= 0
      ? currentList.map((m, i) => (i === idx ? { ...m, ...member } : m))
      : [member, ...currentList];
  return await saveMembersCache(nextList, scopeArg);
};

export const removeMemberFromCache = async (id, scopeArg = null) => {
  if (!id) return false;
  const cached = await loadMembersCache(scopeArg);
  if (!cached?.list) return false;
  const nextList = cached.list.filter((m) => String(m.id || m._id) !== String(id));
  return await saveMembersCache(nextList, scopeArg);
};

const extractMemberIdFromPath = (path) => {
  const clean = String(path || '').split('?')[0].replace(/\/+$/, '');
  const match = clean.match(/^\/api\/members\/([^/]+)(?:\/image)?$/);
  return match ? match[1] : null;
};

/** Map group_id -> local fileUri for pending member creations that also queued a photo. */
export const getPendingMemberCreatePhotoMap = (outboxItems = []) => {
  const map = {};
  for (const item of outboxItems || []) {
    if (
      item.status !== 'done' &&
      item.group_id &&
      item.entity_type === 'member_photo_upload' &&
      item.parsedBody?.fileUri
    ) {
      map[item.group_id] = item.parsedBody.fileUri;
    }
  }
  return map;
};

/**
 * Overlay pending/un-synced outbox mutations (edits, deletes, photo uploads/removals)
 * onto a cached or server member list so UI stays immediately consistent offline.
 */
export const applyMemberOutboxOverlay = (list = [], outboxItems = []) => {
  if (!Array.isArray(list) || !Array.isArray(outboxItems) || outboxItems.length === 0) {
    return list;
  }

  const pendingItems = outboxItems
    .filter((item) => item && item.status !== 'done')
    .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));

  const deletedIds = new Set();
  const updatesById = {};
  const photoUpdatesById = {};

  for (const item of pendingItems) {
    const memberId = extractMemberIdFromPath(item.path);
    if (!memberId) continue;

    if (item.entity_type === 'member_delete') {
      deletedIds.add(String(memberId));
    } else if (item.entity_type === 'member_update' && item.parsedBody) {
      updatesById[String(memberId)] = {
        ...(updatesById[String(memberId)] || {}),
        ...item.parsedBody,
      };
    } else if (item.entity_type === 'member_photo_upload' && item.parsedBody?.fileUri) {
      photoUpdatesById[String(memberId)] = {
        imageUrl: item.parsedBody.fileUri,
        hasImage: true,
        _hasPendingPhoto: true,
      };
    } else if (item.entity_type === 'member_photo_delete') {
      photoUpdatesById[String(memberId)] = {
        imageUrl: null,
        hasImage: false,
        _hasPendingPhoto: true,
      };
    }
  }

  return list
    .filter((m) => !deletedIds.has(String(m.id || m._id)))
    .map((m) => {
      const key = String(m.id || m._id);
      const pendingEdit = updatesById[key];
      const pendingPhoto = photoUpdatesById[key];
      if (!pendingEdit && !pendingPhoto) return m;
      return {
        ...m,
        ...(pendingEdit ? { ...pendingEdit, _hasPendingEdit: true } : {}),
        ...(pendingPhoto || {}),
      };
    });
};
