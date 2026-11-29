import React, { useState, useEffect, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  KeyboardAvoidingView,
  ScrollView,
  Platform,
  ActivityIndicator,
  Linking,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../../context/ThemeContext';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { api } from '../../services/api';
import Input from '../../components/Input';
import Button from '../../components/Button';
import { colors } from '../../theme/colors';

export default function LoginScreen({ navigation }) {
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { login, staffLogin } = useAuth();
  const { showToast } = useToast();

  // Mode: 'owner' | 'staff'
  const [loginMode, setLoginMode] = useState('owner');

  // Form State
  const [gymSlug, setGymSlug] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Validation & Touched state
  const [errors, setErrors] = useState({});
  const [touched, setTouched] = useState({});

  // Gym slug verification state for Staff mode
  const [slugStatus, setSlugStatus] = useState('idle'); // 'idle' | 'checking' | 'valid' | 'invalid'
  const [slugMessage, setSlugMessage] = useState('');

  // Refs for keyboard focus navigation
  const usernameRef = useRef(null);
  const passwordRef = useRef(null);

  // Live debounced slug verification
  useEffect(() => {
    if (loginMode !== 'staff') {
      setSlugStatus('idle');
      setSlugMessage('');
      return;
    }

    const clean = gymSlug.trim().toLowerCase();
    if (!clean) {
      setSlugStatus('idle');
      setSlugMessage('');
      return;
    }

    if (clean.length < 3) {
      setSlugStatus('invalid');
      setSlugMessage('Slug must be at least 3 characters');
      return;
    }

    // Debounce 450ms
    setSlugStatus('checking');
    const timer = setTimeout(async () => {
      try {
        const res = await api.get(`/api/auth/check-slug/${encodeURIComponent(clean)}`);
        // /check-slug returns { available: true } if NO gym has this slug,
        // and { available: false } if the gym EXISTS (which is what staff needs!).
        if (res.ok && res.data) {
          if (res.data.available === false && !res.data.reason) {
            setSlugStatus('valid');
            setSlugMessage('Gym identified successfully');
          } else if (res.data.reason) {
            setSlugStatus('invalid');
            setSlugMessage(res.data.reason);
          } else {
            setSlugStatus('invalid');
            setSlugMessage('No gym registered with this slug');
          }
        } else {
          setSlugStatus('idle');
          setSlugMessage('');
        }
      } catch (err) {
        setSlugStatus('idle');
        setSlugMessage('');
      }
    }, 450);

    return () => clearTimeout(timer);
  }, [gymSlug, loginMode]);

  // Handle mode toggle
  const handleModeSwitch = (mode) => {
    setLoginMode(mode);
    setErrors({});
    setTouched({});
  };

  // Validate form
  const validate = () => {
    const newErrors = {};

    if (loginMode === 'staff') {
      const cleanSlug = gymSlug.trim();
      if (!cleanSlug) {
        newErrors.gymSlug = 'Gym slug is required';
      } else if (slugStatus === 'invalid') {
        newErrors.gymSlug = slugMessage || 'Invalid gym slug';
      }
    }

    if (!username.trim()) {
      newErrors.username = 'Username or email is required';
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
    setTouched({ gymSlug: true, username: true, password: true });
    if (!validate()) {
      showToast('Please fix the errors before logging in', 'error');
      return;
    }

    setIsSubmitting(true);
    try {
      if (loginMode === 'owner') {
        const result = await login(username.trim(), password);
        if (result.success) {
          showToast('Welcome back to EZTRACK!', 'success');
        } else {
          showToast(result.error || 'Invalid username or password', 'error');
        }
      } else {
        const result = await staffLogin(gymSlug.trim(), username.trim(), password);
        if (result.success) {
          showToast('Staff authenticated successfully!', 'success');
        } else {
          showToast(result.error || 'Staff login failed. Check slug & credentials.', 'error');
        }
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
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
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

          {/* Segmented Mode Selector */}
          <View
            style={[
              styles.segmentedContainer,
              {
                backgroundColor: theme.colors.surfaceElevated,
                borderColor: theme.colors.border,
              },
            ]}
          >
            <TouchableOpacity
              style={[
                styles.segmentTab,
                loginMode === 'owner' && [
                  styles.segmentTabActive,
                  { backgroundColor: colors.primary },
                ],
              ]}
              onPress={() => handleModeSwitch('owner')}
              activeOpacity={0.8}
              accessibilityRole="tab"
              accessibilityState={{ selected: loginMode === 'owner' }}
              accessibilityLabel="Owner Login Mode"
            >
              <Ionicons
                name="shield-checkmark"
                size={16}
                color={loginMode === 'owner' ? colors.white : theme.colors.textMuted}
                style={{ marginRight: 6 }}
              />
              <Text
                style={[
                  styles.segmentText,
                  {
                    color: loginMode === 'owner' ? colors.white : theme.colors.textMuted,
                    fontWeight: loginMode === 'owner' ? '700' : '500',
                  },
                ]}
              >
                Owner
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={[
                styles.segmentTab,
                loginMode === 'staff' && [
                  styles.segmentTabActive,
                  { backgroundColor: colors.primary },
                ],
              ]}
              onPress={() => handleModeSwitch('staff')}
              activeOpacity={0.8}
              accessibilityRole="tab"
              accessibilityState={{ selected: loginMode === 'staff' }}
              accessibilityLabel="Staff Login Mode"
            >
              <Ionicons
                name="people"
                size={16}
                color={loginMode === 'staff' ? colors.white : theme.colors.textMuted}
                style={{ marginRight: 6 }}
              />
              <Text
                style={[
                  styles.segmentText,
                  {
                    color: loginMode === 'staff' ? colors.white : theme.colors.textMuted,
                    fontWeight: loginMode === 'staff' ? '700' : '500',
                  },
                ]}
              >
                Staff
              </Text>
            </TouchableOpacity>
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
              {loginMode === 'owner' ? 'Gym Owner Sign In' : 'Staff Portal Access'}
            </Text>
            <Text style={[styles.formDescription, { color: theme.colors.textDim }]}>
              {loginMode === 'owner'
                ? 'Sign in with your administrator account credentials'
                : 'Enter your gym code along with your assigned staff login'}
            </Text>

            {/* Staff Mode: Gym Slug with Live Verification */}
            {loginMode === 'staff' && (
              <View style={styles.slugInputWrapper}>
                <Input
                  label="Gym Slug / Code"
                  placeholder="e.g. iron-fitness"
                  value={gymSlug}
                  onChangeText={(val) => {
                    setGymSlug(val.toLowerCase().replace(/\s+/g, '-'));
                    setTouched((prev) => ({ ...prev, gymSlug: true }));
                  }}
                  onBlur={() => handleBlur('gymSlug')}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="default"
                  returnKeyType="next"
                  onSubmitEditing={() => usernameRef.current?.focus?.()}
                  required
                  error={touched.gymSlug ? errors.gymSlug : undefined}
                  leftIcon={
                    <Ionicons name="business-outline" size={18} color={theme.colors.textDim} />
                  }
                  rightIcon={
                    slugStatus === 'checking' ? (
                      <ActivityIndicator size="small" color={colors.primary} />
                    ) : slugStatus === 'valid' ? (
                      <Ionicons name="checkmark-circle" size={20} color={colors.success} />
                    ) : slugStatus === 'invalid' && gymSlug.length >= 3 ? (
                      <Ionicons name="alert-circle" size={20} color={colors.danger} />
                    ) : null
                  }
                  containerStyle={{ marginBottom: 4 }}
                />

                {/* Slug Verification Live Feedback */}
                {slugStatus === 'valid' && (
                  <View style={styles.slugFeedbackRow}>
                    <Ionicons name="checkmark-circle" size={14} color={colors.success} />
                    <Text style={[styles.slugFeedbackText, { color: colors.success }]}>
                      {slugMessage}
                    </Text>
                  </View>
                )}
                {slugStatus === 'invalid' && slugMessage && (
                  <View style={styles.slugFeedbackRow}>
                    <Ionicons name="close-circle" size={14} color={colors.danger} />
                    <Text style={[styles.slugFeedbackText, { color: colors.danger }]}>
                      {slugMessage}
                    </Text>
                  </View>
                )}
                <View style={{ height: 12 }} />
              </View>
            )}

            {/* Username / Email */}
            <Input
              label={loginMode === 'owner' ? 'Username or Email' : 'Staff Username'}
              placeholder={loginMode === 'owner' ? 'admin@gym.com' : 'trainer_alex'}
              value={username}
              onChangeText={(val) => {
                setUsername(val);
                setTouched((prev) => ({ ...prev, username: true }));
              }}
              onBlur={() => handleBlur('username')}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType={loginMode === 'owner' ? 'email-address' : 'default'}
              returnKeyType="next"
              onSubmitEditing={() => passwordRef.current?.focus?.()}
              required
              error={touched.username ? errors.username : undefined}
              leftIcon={<Ionicons name="person-outline" size={18} color={theme.colors.textDim} />}
            />

            {/* Password */}
            <Input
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

            {/* Submit Action Button */}
            <Button
              title={
                isSubmitting
                  ? 'Authenticating...'
                  : loginMode === 'owner'
                  ? 'Sign In as Owner'
                  : 'Sign In to Gym'
              }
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
            {loginMode === 'owner' ? (
              <Text style={[styles.footerText, { color: theme.colors.textDim }]}>
                New gym owner? Create your gym account on{' '}
                <Text
                  style={{ color: colors.primary, fontWeight: '600' }}
                  onPress={() => Linking.openURL('https://eztrack.in').catch(() => {})}
                >
                  eztrack.in
                </Text>
              </Text>
            ) : (
              <Text style={[styles.footerText, { color: theme.colors.textDim }]}>
                Forgot your credentials? Contact your Gym Administrator or Manager for assistance.
              </Text>
            )}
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
    backgroundColor: 'rgba(32, 178, 170, 0.12)',
    borderWidth: 1.5,
    borderColor: 'rgba(32, 178, 170, 0.3)',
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
  segmentedContainer: {
    flexDirection: 'row',
    borderRadius: 14,
    borderWidth: 1,
    padding: 4,
    marginBottom: 20,
  },
  segmentTab: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 10,
    borderRadius: 10,
  },
  segmentTabActive: {
    shadowColor: colors.primary,
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.25,
    shadowRadius: 4,
    elevation: 3,
  },
  segmentText: {
    fontSize: 14,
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
  slugInputWrapper: {
    width: '100%',
  },
  slugFeedbackRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 2,
    paddingHorizontal: 4,
    gap: 6,
  },
  slugFeedbackText: {
    fontSize: 12,
    fontWeight: '500',
  },
  submitBtn: {
    marginTop: 8,
    borderRadius: 12,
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
