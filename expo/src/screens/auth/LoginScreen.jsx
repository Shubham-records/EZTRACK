import React, { useState, useRef, useEffect } from 'react';
import {
  View,
  Text,
  StyleSheet,
  KeyboardAvoidingView,
  ScrollView,
  Platform,
  Linking,
  TouchableOpacity,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../../context/ThemeContext';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import Input from '../../components/Input';
import Button from '../../components/Button';
import { colors } from '../../theme/colors';
import { getBaseUrl } from '../../services/api';
import { BannerList } from '../../components/AccessBanner';
import { useNetInfo } from '@react-native-community/netinfo';

export default function LoginScreen({ navigation }) {
  const insets = useSafeAreaInsets();
  // No internet: the device has no network, or the network has no internet access.
  // isInternetReachable is null until the check is done; only false means offline.
  const netInfo = useNetInfo();
  const noInternet = netInfo.isConnected === false || netInfo.isInternetReachable === false;
  const { theme } = useTheme();
  const { login } = useAuth();
  const { showToast } = useToast();

  // Form State
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Public maintenance notice (unauthenticated)
  const [maintenance, setMaintenance] = useState(null);
  useEffect(() => {
    let cancelled = false;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId = setTimeout(() => controller?.abort(), 8000);
    (async () => {
      try {
        const res = await fetch(`${getBaseUrl()}/api/public/maintenance`, {
          credentials: 'omit',
          signal: controller?.signal,
        });
        if (!res.ok) return;
        const data = await res.json();
        if (!cancelled && data && typeof data === 'object') setMaintenance(data);
      } catch (_) {
        // ignore: offline or server error
      } finally {
        clearTimeout(timeoutId);
      }
    })();
    return () => {
      cancelled = true;
      clearTimeout(timeoutId);
      controller?.abort();
    };
  }, []);

  // Validation & Touched state
  const [errors, setErrors] = useState({});
  const [touched, setTouched] = useState({});

  // Refs for keyboard focus navigation
  const passwordRef = useRef(null);

  // Validate form
  const validate = () => {
    const newErrors = {};

    if (!identifier.trim()) {
      newErrors.identifier = 'Username or email is required';
    }

    if (!password) {
      newErrors.password = 'Password is required';
    } else if (password.length < 4) {
      newErrors.password = 'Password must be at least 4 characters';
    }

    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const handleBlur = (field) => {
    setTouched((prev) => ({ ...prev, [field]: true }));
  };

  // Submit handler
  const handleLogin = async () => {
    setTouched({ identifier: true, password: true });
    if (!validate()) {
      showToast('Please fix the errors before logging in', 'error');
      return;
    }
    if (noInternet) {
      showToast('No internet connection. Check your connection and try again.', 'error');
      return;
    }

    setIsSubmitting(true);
    try {
      const result = await login(identifier.trim(), password);
      if (result.success) {
        showToast('Welcome back to EZTRACK!', 'success');
      } else {
        showToast(result.error || 'Invalid username/email or password.', 'error');
      }
    } catch (err) {
      showToast('Connection error. Please check network.', 'error');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <KeyboardAvoidingView
        style={styles.keyboardContainer}
        behavior="padding"
      >
        <ScrollView
          contentContainerStyle={[
            styles.scrollContent,
            {
              paddingTop: Math.max(insets.top, 24) + 16,
              paddingBottom: Math.max(insets.bottom, 20) + 24,
            },
          ]}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          {noInternet ? (
            <View
              testID="login-no-internet-banner"
              accessibilityRole="alert"
              style={{ flexDirection: 'row', alignItems: 'center', backgroundColor: colors.error || '#DC2626', borderRadius: 8, paddingVertical: 10, paddingHorizontal: 12, marginBottom: 12 }}
            >
              <Ionicons name="cloud-offline-outline" size={16} color="#FFFFFF" style={{ marginRight: 8 }} />
              <Text style={{ color: '#FFFFFF', fontWeight: '600', flex: 1 }}>No internet connection</Text>
            </View>
          ) : null}
          {maintenance && (maintenance.noticeVisible || maintenance.restrictInEffect) ? (
            <View style={{ marginHorizontal: -20, marginBottom: 12 }}>
              <BannerList
                banners={[
                  ...(maintenance.noticeVisible
                    ? [{ type: 'maintenance', tone: 'info', icon: 'construct-outline', text: maintenance.noticeMessage || 'Scheduled maintenance is planned.' }]
                    : []),
                  ...(maintenance.restrictInEffect
                    ? [{ type: 'restrict', tone: 'warning', icon: 'pause-circle-outline', text: maintenance.restrictMessage || 'Operations are paused for maintenance.' }]
                    : []),
                ]}
              />
            </View>
          ) : null}

          {/* Brand Header */}
          <View style={styles.brandContainer}>
            <View style={styles.logoBadge}>
              <Ionicons name="barbell" size={32} color={colors.primary} />
            </View>
            <Text style={[styles.brandTitle, { color: theme.colors.text }]}>
              EZ<Text style={{ color: colors.primary }}>TRACK</Text>
            </Text>
            <Text style={[styles.brandSubtitle, { color: theme.colors.textMuted }]}>
              Smart Gym Management & POS
            </Text>
          </View>

          {/* Login Card Form */}
          <View
            style={[
              styles.formCard,
              {
                backgroundColor: theme.colors.card,
                borderColor: theme.colors.cardBorder,
              },
            ]}
          >
            <Text style={[styles.formHeading, { color: theme.colors.text }]}>
              Sign In
            </Text>
            <Text style={[styles.formDescription, { color: theme.colors.textDim }]}>
              Sign in with your username or email
            </Text>

            {/* Username / Email */}
            <Input
              testID="login-identifier-input"
              label="Username or Email"
              placeholder="admin@gym.com or username"
              value={identifier}
              onChangeText={(val) => {
                setIdentifier(val);
                setTouched((prev) => ({ ...prev, identifier: true }));
              }}
              onBlur={() => handleBlur('identifier')}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="email-address"
              returnKeyType="next"
              onSubmitEditing={() => passwordRef.current?.focus?.()}
              required
              error={touched.identifier ? errors.identifier : undefined}
              leftIcon={<Ionicons name="person-outline" size={18} color={theme.colors.textDim} />}
            />

            {/* Password */}
            <Input
              testID="login-password-input"
              label="Password"
              placeholder="••••••••"
              value={password}
              onChangeText={(val) => {
                setPassword(val);
                setTouched((prev) => ({ ...prev, password: true }));
              }}
              onBlur={() => handleBlur('password')}
              secureTextEntry
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="go"
              onSubmitEditing={handleLogin}
              required
              error={touched.password ? errors.password : undefined}
              leftIcon={
                <Ionicons name="lock-closed-outline" size={18} color={theme.colors.textDim} />
              }
            />

            <TouchableOpacity
              testID="login-forgot-password-btn"
              onPress={() => navigation.navigate('ForgotPassword')}
              style={styles.forgotPasswordBtn}
              hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
            >
              <Text style={styles.forgotPasswordText}>Forgot password?</Text>
            </TouchableOpacity>

            {/* Submit Action Button */}
            <Button
              testID="login-submit-btn"
              title={isSubmitting ? 'Authenticating...' : 'Sign In'}
              onPress={handleLogin}
              loading={isSubmitting}
              disabled={isSubmitting}
              variant="primary"
              size="lg"
              icon={
                !isSubmitting ? (
                  <Ionicons
                    name="log-in-outline"
                    size={20}
                    color={colors.white}
                    style={{ marginRight: 8 }}
                  />
                ) : null
              }
              style={styles.submitBtn}
            />
          </View>

          {/* Helpful Footer Links */}
          <View style={styles.footerContainer}>
            <Text style={[styles.footerText, { color: theme.colors.textDim }]}>
              New gym owner? Create your gym account on{' '}
              <Text
                style={{ color: colors.primary, fontWeight: '600' }}
                onPress={() => Linking.openURL('https://eztrack.pages.dev').catch(() => { })}
              >
                eztrack.pages.dev
              </Text>
            </Text>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  keyboardContainer: {
    flex: 1,
  },
  scrollContent: {
    flexGrow: 1,
    paddingHorizontal: 20,
    justifyContent: 'center',
  },
  brandContainer: {
    alignItems: 'center',
    marginBottom: 24,
  },
  logoBadge: {
    width: 64,
    height: 64,
    borderRadius: 20,
    backgroundColor: 'rgba(22, 163, 74, 0.12)',
    borderWidth: 1.5,
    borderColor: 'rgba(22, 163, 74, 0.3)',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 12,
  },
  brandTitle: {
    fontSize: 28,
    fontWeight: '900',
    letterSpacing: 1.5,
  },
  brandSubtitle: {
    fontSize: 13,
    marginTop: 4,
    fontWeight: '500',
  },
  formCard: {
    borderRadius: 20,
    padding: 20,
    borderWidth: 1,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.2,
    shadowRadius: 10,
    elevation: 5,
  },
  formHeading: {
    fontSize: 18,
    fontWeight: '700',
    marginBottom: 4,
  },
  formDescription: {
    fontSize: 12,
    lineHeight: 18,
    marginBottom: 20,
  },
  submitBtn: {
    marginTop: 8,
    borderRadius: 12,
  },
  forgotPasswordBtn: {
    alignSelf: 'flex-end',
    marginTop: -6,
    marginBottom: 10,
  },
  forgotPasswordText: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.primary,
  },
  footerContainer: {
    marginTop: 24,
    alignItems: 'center',
    paddingHorizontal: 16,
  },
  footerText: {
    fontSize: 12,
    textAlign: 'center',
    lineHeight: 18,
  },
});
