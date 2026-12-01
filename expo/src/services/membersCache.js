import AsyncStorage from '@react-native-async-storage/async-storage';
import { getStoredAuthScope } from './httpClient';

// Scoped by gym AND user so a different login never sees another account's list.
const resolveKey = async (scopeArg = null) => {
  const scope = scopeArg?.gymId
    ? { gymId: String(scopeArg.gymId), userId: scopeArg.userId ? String(scopeArg.userId) : 'owner' }
    : await getStoredAuthScope();
  if (!scope?.gymId) return null;
  return `ezt_members_list_${scope.gymId}_${scope.userId || 'owner'}`;
};

/** Persist the last successful first page of the members list. */
export const saveMembersCache = async (list, scopeArg = null) => {
  try {
    const key = await resolveKey(scopeArg);
    if (!key || !Array.isArray(list)) return;
    await AsyncStorage.setItem(key, JSON.stringify({ savedAt: new Date().toISOString(), list }));
  } catch (_) {}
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
