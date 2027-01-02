import React, { createContext, useContext, useState, useRef, useCallback } from 'react';
import { View, Text, StyleSheet, Animated, TouchableOpacity, Platform } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { colors } from '../theme/colors';

const ToastContext = createContext();

export const ToastProvider = ({ children }) => {
  const [toast, setToast] = useState(null);
  const fadeAnim = useRef(new Animated.Value(0)).current;
  const slideAnim = useRef(new Animated.Value(-80)).current;
  const timeoutRef = useRef(null);

  const hideToast = useCallback(() => {
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    Animated.parallel([
      Animated.timing(fadeAnim, {
        toValue: 0,
        duration: 220,
        useNativeDriver: true,
      }),
      Animated.timing(slideAnim, {
        toValue: -80,
        duration: 220,
        useNativeDriver: true,
      }),
    ]).start(() => setToast(null));
  }, [fadeAnim, slideAnim]);

  const showToast = useCallback(
    (message, type = 'info', duration = 3500) => {
      if (!message) return;
      if (timeoutRef.current) clearTimeout(timeoutRef.current);

      setToast({ message, type });

      Animated.parallel([
        Animated.timing(fadeAnim, {
          toValue: 1,
          duration: 250,
          useNativeDriver: true,
        }),
        Animated.timing(slideAnim, {
          toValue: 0,
          duration: 250,
          useNativeDriver: true,
        }),
      ]).start();

      timeoutRef.current = setTimeout(() => {
        hideToast();
      }, duration);
    },
    [fadeAnim, slideAnim, hideToast]
  );

  const getToastIcon = (type) => {
    switch (type) {
      case 'waiting':
        return { name: 'time-outline', color: colors.success };
      case 'success':
        return { name: 'checkmark-circle', color: colors.success };
      case 'error':
        return { name: 'alert-circle', color: colors.danger };
      case 'warning':
        return { name: 'warning', color: colors.warning };
      default:
        return { name: 'information-circle', color: colors.info };
    }
  };

  return (
    <ToastContext.Provider
      value={{ showToast, hideToast, toast, fadeAnim, slideAnim, getToastIcon }}
    >
      {children}
      <ToastViewport />
    </ToastContext.Provider>
  );
};

export const ToastViewport = () => {
  const ctx = useContext(ToastContext);
  if (!ctx?.toast) return null;
  const { toast, fadeAnim, slideAnim, hideToast, getToastIcon } = ctx;

  return (
    <SafeAreaView pointerEvents="box-none" style={styles.safeArea}>
      <Animated.View
        style={[
          styles.toastContainer,
          {
            opacity: fadeAnim,
            transform: [{ translateY: slideAnim }],
          },
        ]}
      >
        <TouchableOpacity
          testID="app-toast"
          activeOpacity={0.9}
          onPress={hideToast}
          style={[
            styles.toastContent,
            toast.type === 'error' && styles.errorToast,
            (toast.type === 'success' || toast.type === 'waiting') && styles.successToast,
            toast.type === 'warning' && styles.warningToast,
          ]}
          accessibilityRole="alert"
          accessibilityLiveRegion="assertive"
        >
          <Ionicons
            name={getToastIcon(toast.type).name}
            size={22}
            color={getToastIcon(toast.type).color}
            style={styles.icon}
          />
          <Text
            testID="app-toast-message"
            style={[styles.messageText, toast.type === 'waiting' && { color: colors.success }]}
            numberOfLines={3}
          >
            {toast.message}
          </Text>
          <TouchableOpacity onPress={hideToast} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}>
            <Ionicons name="close" size={18} color="#a1a1aa" />
          </TouchableOpacity>
        </TouchableOpacity>
      </Animated.View>
    </SafeAreaView>
  );
};

export const useToast = () => {
  const context = useContext(ToastContext);
  if (!context) {
    throw new Error('useToast must be used within a ToastProvider');
  }
  return context;
};

const styles = StyleSheet.create({
  safeArea: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: 9999,
    alignItems: 'center',
  },
  toastContainer: {
    width: '92%',
    maxWidth: 480,
    marginTop: Platform.OS === 'android' ? 40 : 10,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.35,
    shadowRadius: 8,
    elevation: 8,
  },
  toastContent: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#18181b',
    paddingVertical: 14,
    paddingHorizontal: 16,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: '#27272a',
  },
  errorToast: {
    borderColor: 'rgba(239, 68, 68, 0.4)',
    backgroundColor: '#1c1315',
  },
  successToast: {
    borderColor: 'rgba(16, 185, 129, 0.4)',
    backgroundColor: '#111d17',
  },
  warningToast: {
    borderColor: 'rgba(245, 158, 11, 0.4)',
    backgroundColor: '#1e1a12',
  },
  icon: {
    marginRight: 12,
  },
  messageText: {
    flex: 1,
    color: '#fafafa',
    fontSize: 14,
    fontWeight: '500',
    lineHeight: 20,
  },
});
