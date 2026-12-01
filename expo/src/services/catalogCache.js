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

export const getCachedProductById = async (id, gymId = null) => {
  if (!id) return null;
  const cached = await loadProductsCache(gymId);
  if (!cached?.list) return null;
  return cached.list.find((p) => String(p.id || p._id) === String(id)) || null;
};

export const upsertProductInCache = async (product, gymId = null) => {
  if (!product) return false;
  const id = product.id || product._id;
  if (!id) return false;
  const cached = await loadProductsCache(gymId);
  const currentList = Array.isArray(cached?.list) ? cached.list : [];
  const idx = currentList.findIndex((p) => String(p.id || p._id) === String(id));
  const nextList =
    idx >= 0
      ? currentList.map((p, i) => (i === idx ? { ...p, ...product } : p))
      : [product, ...currentList];
  return await saveProductsCache(nextList, gymId);
};

export const removeProductFromCache = async (id, gymId = null) => {
  if (!id) return false;
  const cached = await loadProductsCache(gymId);
  if (!cached?.list) return false;
  const nextList = cached.list.filter((p) => String(p.id || p._id) !== String(id));
  return await saveProductsCache(nextList, gymId);
};

const extractProteinIdFromPath = (path) => {
  const clean = String(path || '').split('?')[0].replace(/\/+$/, '');
  const match = clean.match(/^\/api\/proteins\/([^/]+)(?:\/image)?$/);
  if (!match) return null;
  if (match[1] === 'bulk-delete' || match[1] === 'bulk-create' || match[1] === 'brands') {
    return null;
  }
  return match[1];
};

/** Map group_id -> local fileUri for pending supplement creations that also queued a photo. */
export const getPendingProductCreatePhotoMap = (outboxItems = []) => {
  const map = {};
  for (const item of outboxItems || []) {
    if (
      item.status !== 'done' &&
      item.group_id &&
      item.entity_type === 'protein_photo_upload' &&
      item.parsedBody?.fileUri
    ) {
      map[item.group_id] = item.parsedBody.fileUri;
    }
  }
  return map;
};

/**
 * Overlay pending/un-synced outbox mutations (edits, deletes, photo uploads/removals)
 * onto a cached or server supplement list so UI stays immediately consistent offline.
 */
export const applyProductOutboxOverlay = (list = [], outboxItems = []) => {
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
    const proteinId = extractProteinIdFromPath(item.path);
    if (!proteinId) continue;

    if (item.entity_type === 'protein_delete') {
      deletedIds.add(String(proteinId));
    } else if (item.entity_type === 'protein_update' && item.parsedBody) {
      updatesById[String(proteinId)] = {
        ...(updatesById[String(proteinId)] || {}),
        ...item.parsedBody,
      };
    } else if (item.entity_type === 'protein_photo_upload' && item.parsedBody?.fileUri) {
      photoUpdatesById[String(proteinId)] = {
        imageUrl: item.parsedBody.fileUri,
        hasImage: true,
        _hasPendingPhoto: true,
      };
    } else if (item.entity_type === 'protein_photo_delete') {
      photoUpdatesById[String(proteinId)] = {
        imageUrl: null,
        hasImage: false,
        _hasPendingPhoto: true,
      };
    }
  }

  return list
    .filter((p) => !deletedIds.has(String(p.id || p._id)))
    .map((p) => {
      const key = String(p.id || p._id);
      const pendingEdit = updatesById[key];
      const pendingPhoto = photoUpdatesById[key];
      if (!pendingEdit && !pendingPhoto) return p;

      const merged = {
        ...p,
        ...(pendingEdit ? { ...pendingEdit, _hasPendingEdit: true } : {}),
        ...(pendingPhoto || {}),
      };

      if (pendingEdit) {
        const qty = parseFloat(merged.Quantity) || 0;
        const landing = parseFloat(merged.LandingPrice) || 0;
        const selling = parseFloat(merged.SellingPrice) || 0;
        merged.TotalPrice = Number((qty * landing).toFixed(2));
        merged.ProfitAmount = Number((selling - landing).toFixed(2));
      }

      return merged;
    });
};
