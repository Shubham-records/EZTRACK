import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  api,
  STORAGE_KEYS,
  storeTokens,
  clearAuthStorage,
  getAccessToken,
  getRefreshToken,
  initBaseUrl,
  onUnauthorized,
  logoutRequest,
  extractErrorMessage,
} from '../services/api';
import { rememberAuthScope, getStoredAuthScope, setBackendReachable } from '../services/httpClient';
import {
  registerBackgroundSync,
  unregisterBackgroundSync,
} from '../services/backgroundSync';

const decodeJwtPayload = (token) => {
  try {
    if (!token || typeof token !== 'string') return null;
    const segment = token.split('.')[1];
    if (!segment) return null;
    const base64 = segment.replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (base64.length % 4)) % 4;
    const padded = base64 + '='.repeat(padLen);
    return JSON.parse(atob(padded));
  } catch (_) {
    return null;
  }
};

// The longest wait for the server when the app starts.
const START_LIMIT_MS = 8000;

// A request that passes the limit gives status 0, as with no network. The request itself goes on,
// so that a late 401 still ends the session. `onLate` gets a late answer from the server.
const limitRequests = (requests, limitMs, onLate) => {
  let timer;
  const limit = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), limitMs);
  });
  return Promise.all(
    requests.map(async (request) => {
      const res = await Promise.race([request, limit]);
      if (res) return res;
      setBackendReachable(false);
      request.then((late) => late?.status > 0 && onLate(), () => {});
      return { ok: false, status: 0, data: null };
    })
  ).finally(() => clearTimeout(timer));
};

const AuthContext = createContext();

export const AuthProvider = ({ children }) => {
  const [currentUser, setCurrentUser] = useState(null);
  const [userRole, setUserRole] = useState(null);
  const [gymId, setGymId] = useState(null);
  const [userId, setUserId] = useState(null);
  const [isPrimaryOwner, setIsPrimaryOwner] = useState(false);
  const [gymInfo, setGymInfo] = useState({ gymName: 'EZTRACK', slogan: '' });
  const [gymLogoUrl, setGymLogoUrl] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const currentUserRef = useRef(currentUser);
  // Logout, login and a 401 start a new session. An older load must then write nothing.
  const sessionRef = useRef(0);

  useEffect(() => {
    currentUserRef.current = currentUser;
  }, [currentUser]);

  // Load User and Gym details. `limitMs` is set only at app start.
  const loadUserData = useCallback(async ({ limitMs } = {}) => {
    const session = sessionRef.current;
    const isStale = () => session !== sessionRef.current;
    try {
      const token = await getAccessToken();
      if (isStale()) return false;
      if (!token) {
        currentUserRef.current = null;
        setCurrentUser(null);
        setUserRole(null);
        setGymId(null);
        setUserId(null);
        setIsPrimaryOwner(false);
        setIsLoading(false);
        return false;
      }

      let storedMeta = null;
      try {
        const rawMeta = await AsyncStorage.getItem(STORAGE_KEYS.USER_DATA);
        if (rawMeta) storedMeta = JSON.parse(rawMeta);
      } catch (_) {}
      if (isStale()) return false;

      const jwtPayload = decodeJwtPayload(token);

      // Fetch user profile and branch info
      const requests = [
        api.get('/api/auth/me'),
        api.get('/api/branch-details?include_logo=true'),
      ];
      // A late answer loads the user data again, one time.
      let reloaded = false;
      const reloadOnce = () => {
        if (reloaded || isStale()) return;
        reloaded = true;
        loadUserData();
      };
      const [userRes, branchRes] = await (limitMs
        ? limitRequests(requests, limitMs, reloadOnce)
        : Promise.all(requests));
      if (isStale()) return false;

      if (userRes.ok && userRes.data) {
        const resolvedRole = (userRes.data.role || storedMeta?.role || jwtPayload?.role || 'STAFF').toUpperCase();
        const resolvedGymId = userRes.data.gym_id ?? userRes.data.gymId ?? storedMeta?.gym_id ?? jwtPayload?.gymId ?? jwtPayload?.sub ?? null;
        const resolvedUserId = userRes.data.user_id ?? userRes.data.userId ?? storedMeta?.user_id ?? jwtPayload?.userId ?? null;
        // Least privilege: if JWT decoding failed, treat user as NOT primary owner
        const resolvedIsPrimaryOwner = Boolean(
          jwtPayload && resolvedRole === 'OWNER' && !resolvedUserId
        );
        currentUserRef.current = userRes.data;
        setCurrentUser(userRes.data);
        setUserRole(resolvedRole);
        setGymId(resolvedGymId);
        if (resolvedGymId) rememberAuthScope({ gymId: resolvedGymId, userId: resolvedUserId });
        setUserId(resolvedUserId);
        setIsPrimaryOwner(resolvedIsPrimaryOwner);

        if (branchRes.ok && branchRes.data) {
          setGymInfo({
            gymName: branchRes.data.gymName || 'EZTRACK',
            slogan: branchRes.data.slogan || '',
          });
          if (branchRes.data.hasLogo && branchRes.data.logoUrl) {
            setGymLogoUrl(branchRes.data.logoUrl);
          }
        }
        return true;
      } else if (userRes.status === 401 || userRes.status === 403) {
        await clearAuthStorage();
        if (isStale()) return false;
        currentUserRef.current = null;
        setCurrentUser(null);
        setUserRole(null);
        setGymId(null);
        setUserId(null);
        setIsPrimaryOwner(false);
        return false;
      } else if (currentUserRef.current) {
        // Keep the loaded session when /api/auth/me fails with a transient status.
        return true;
      } else if (storedMeta?.gym_id || jwtPayload?.gymId || jwtPayload?.sub) {
        // Offline startup: preserve local session from stored metadata / JWT until back online
        const resolvedRole = (storedMeta?.role || jwtPayload?.role || 'STAFF').toUpperCase();
        const resolvedGymId = storedMeta?.gym_id ?? jwtPayload?.gymId ?? jwtPayload?.sub ?? null;
        const resolvedUserId = storedMeta?.user_id ?? jwtPayload?.userId ?? null;
        const resolvedIsPrimaryOwner = Boolean(
          jwtPayload && resolvedRole === 'OWNER' && !resolvedUserId
        );
        const offlineUser = {
          username: jwtPayload?.username || 'Offline Session',
          role: resolvedRole,
          gym_id: resolvedGymId,
          user_id: resolvedUserId,
          offlineSession: true,
        };
        currentUserRef.current = offlineUser;
        setCurrentUser(offlineUser);
        setUserRole(resolvedRole);
        setGymId(resolvedGymId);
        if (resolvedGymId) rememberAuthScope({ gymId: resolvedGymId, userId: resolvedUserId });
        setUserId(resolvedUserId);
        setIsPrimaryOwner(resolvedIsPrimaryOwner);
        return true;
      } else {
        setCurrentUser(null);
        setUserRole(null);
        setGymId(null);
        setUserId(null);
        setIsPrimaryOwner(false);
        return false;
      }
    } catch (e) {
      console.error('Failed to load user session', e);
      return false;
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    const initialize = async () => {
      await initBaseUrl();
      await loadUserData({ limitMs: START_LIMIT_MS });
      const scope = await getStoredAuthScope();
      if (scope) {
        registerBackgroundSync().catch(() => {});
      }
    };
    initialize();

    const unsubscribe = onUnauthorized(() => {
      sessionRef.current += 1;
      unregisterBackgroundSync().catch(() => {});
      currentUserRef.current = null;
      setCurrentUser(null);
      setUserRole(null);
      setGymId(null);
      setUserId(null);
      setIsPrimaryOwner(false);
      setGymLogoUrl(null);
    });

    return () => unsubscribe();
  }, [loadUserData]);

  // Unified login (username or email)
  const login = async (identifier, password) => {
    sessionRef.current += 1;
    // Stop after 30 s so a bad connection does not keep the screen waiting.
    const res = await api.post('/api/auth/login', {
      identifier: identifier.trim(),
      password,
    }, { timeoutMs: 30000 });
    if (res.ok && res.data) {
      await storeTokens({
        access_token: res.data.access_token,
        refresh_token: res.data.refresh_token,
        csrf_token: res.data.csrf_token,
      });
      const authMeta = {
        role: res.data.role ?? null,
        gym_id: res.data.gym_id ?? null,
        user_id: res.data.user_id ?? null,
      };
      await AsyncStorage.setItem(STORAGE_KEYS.USER_DATA, JSON.stringify(authMeta));
      if (authMeta.gym_id) await rememberAuthScope({ gymId: authMeta.gym_id, userId: authMeta.user_id });
      if (authMeta.role) setUserRole(authMeta.role);
      setGymId(authMeta.gym_id);
      setUserId(authMeta.user_id);
      await loadUserData();
      registerBackgroundSync().catch(() => {});
      return { success: true, message: res.data.message || 'Login successful' };
    }
    // Status 0 means no response (no internet, server not reachable, or time limit).
    if (!res.status) {
      return {
        success: false,
        error: 'No internet connection. Check your connection and try again.',
      };
    }
    return {
      success: false,
      error: extractErrorMessage(res.data, 'Login failed. Please check credentials.'),
    };
  };

  const logout = async () => {
    sessionRef.current += 1;
    const [token, refreshToken] = await Promise.all([
      getAccessToken(),
      getRefreshToken(),
    ]);
    await clearAuthStorage();
    unregisterBackgroundSync().catch(() => {});
    currentUserRef.current = null;
    setCurrentUser(null);
    setUserRole(null);
    setGymId(null);
    setUserId(null);
    setIsPrimaryOwner(false);
    setGymLogoUrl(null);
    logoutRequest({ token, refreshToken });
  };

  const refreshProfile = async () => {
    await loadUserData();
  };

  return (
    <AuthContext.Provider
      value={{
        currentUser,
        userRole,
        gymId,
        userId,
        isPrimaryOwner,
        gymInfo,
        gymLogoUrl,
        isLoading,
        isAuthenticated: !!currentUser,
        login,
        logout,
        refreshProfile,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
