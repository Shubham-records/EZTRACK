import AsyncStorage from '@react-native-async-storage/async-storage';
import { getStoredAuthScope } from './httpClient';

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
    if (!gid || !Array.isArray(list)) return;
    await AsyncStorage.setItem(
      keyFor(gid),
      JSON.stringify({ savedAt: new Date().toISOString(), list })
    );
  } catch (_) {}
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
