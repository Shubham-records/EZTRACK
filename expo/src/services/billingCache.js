import AsyncStorage from '@react-native-async-storage/async-storage';
import { getStoredAuthScope } from './httpClient';

// Last successful response per gym for lookups used by billing forms
// (pricing matrices, settings, terms, pending balances). Same pattern as catalogCache.js.

export const BILLING_CACHE_KEYS = {
  MEMBER_MATRIX: 'member_matrix',
  PT_MATRIX: 'pt_matrix',
  GYM_SETTINGS: 'gym_settings',
  BRANCH_DETAILS: 'branch_details',
  TERMS_PREFIX: 'terms_',
};

const keyFor = (gymId, name) => `ezt_billing_${name}_${gymId}`;

const resolveGymId = async (gymId) => {
  if (gymId) return String(gymId);
  const scope = await getStoredAuthScope();
  return scope?.gymId || null;
};

/** Persist `data` under `name` for the current gym. Returns false if skipped or storage fails. */
export const saveBillingCache = async (name, data, gymId = null) => {
  try {
    const gid = await resolveGymId(gymId);
    if (!gid || data === undefined || data === null) return false;
    await AsyncStorage.setItem(
      keyFor(gid, name),
      JSON.stringify({ savedAt: new Date().toISOString(), data })
    );
    return true;
  } catch (_) {
    return false;
  }
};

/** Returns { savedAt, data } or null. */
export const loadBillingCache = async (name, gymId = null) => {
  try {
    const gid = await resolveGymId(gymId);
    if (!gid) return null;
    const raw = await AsyncStorage.getItem(keyFor(gid, name));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && parsed.data !== undefined ? parsed : null;
  } catch (_) {
    return null;
  }
};
