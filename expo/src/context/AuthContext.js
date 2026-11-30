import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  api,
  STORAGE_KEYS,
  storeTokens,
  clearAuthStorage,
  getAccessToken,
  initBaseUrl,
  onUnauthorized,
  extractErrorMessage,
} from '../services/api';

const AuthContext = createContext();

export const AuthProvider = ({ children }) => {
  const [currentUser, setCurrentUser] = useState(null);
  const [userRole, setUserRole] = useState(null);
  const [gymId, setGymId] = useState(null);
  const [userId, setUserId] = useState(null);
  const [gymInfo, setGymInfo] = useState({ gymName: 'EZTRACK', slogan: '' });
  const [gymLogoUrl, setGymLogoUrl] = useState(null);
  const [isLoading, setIsLoading] = useState(true);

  // Load User and Gym details
  const loadUserData = useCallback(async () => {
    try {
      const token = await getAccessToken();
      if (!token) {
        setCurrentUser(null);
        setUserRole(null);
        setGymId(null);
        setUserId(null);
        setIsLoading(false);
        return false;
      }

      let storedMeta = null;
      try {
        const rawMeta = await AsyncStorage.getItem(STORAGE_KEYS.USER_DATA);
        if (rawMeta) storedMeta = JSON.parse(rawMeta);
      } catch (_) {}

      // Fetch user profile and branch info
      const [userRes, branchRes] = await Promise.all([
        api.get('/api/auth/me'),
        api.get('/api/branch-details?include_logo=true'),
      ]);

      if (userRes.ok && userRes.data) {
        setCurrentUser(userRes.data);
        setUserRole(userRes.data.role || storedMeta?.role || null);
        setGymId(userRes.data.gym_id ?? userRes.data.gymId ?? storedMeta?.gym_id ?? null);
        setUserId(userRes.data.user_id ?? userRes.data.userId ?? storedMeta?.user_id ?? null);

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
      } else {
        await clearAuthStorage();
        setCurrentUser(null);
        setUserRole(null);
        setGymId(null);
        setUserId(null);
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
      await loadUserData();
    };
    initialize();

    const unsubscribe = onUnauthorized(() => {
      setCurrentUser(null);
      setUserRole(null);
      setGymId(null);
      setUserId(null);
    });

    return () => unsubscribe();
  }, [loadUserData]);

  // Unified login (username or email)
  const login = async (identifier, password) => {
    const res = await api.post('/api/auth/login', {
      identifier: identifier.trim(),
      password,
    });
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
      if (authMeta.role) setUserRole(authMeta.role);
      setGymId(authMeta.gym_id);
      setUserId(authMeta.user_id);
      await loadUserData();
      return { success: true, message: res.data.message || 'Login successful' };
    }
    return {
      success: false,
      error: extractErrorMessage(res.data, 'Login failed. Please check credentials.'),
    };
  };

  const logout = async () => {
    try {
      await api.post('/api/auth/logout', {});
    } catch (_) {}
    await clearAuthStorage();
    setCurrentUser(null);
    setUserRole(null);
    setGymId(null);
    setUserId(null);
    setGymLogoUrl(null);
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
