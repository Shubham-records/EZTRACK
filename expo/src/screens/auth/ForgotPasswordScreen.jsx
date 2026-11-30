import React, { useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  KeyboardAvoidingView,
  ScrollView,
  Platform,
  TouchableOpacity,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../../context/ThemeContext';
import { useToast } from '../../context/ToastContext';
import { api } from '../../services/api';
import Input from '../../components/Input';
import Button from '../../components/Button';
import { colors } from '../../theme/colors';

function checkPasswordStrength(password) {
  if (!password || password.length < 8) {
    return 'Password must be at least 8 characters long.';
  }
  if (!/[A-Z]/.test(password)) {
    return 'Password must contain at least one uppercase letter.';
  }
  if (!/[0-9]/.test(password)) {
    return 'Password must contain at least one digit.';
  }
  return null;
}

export default function ForgotPasswordScreen({ navigation }) {
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { showToast } = useToast();

  const [step, setStep] = useState('identifier'); // 'identifier' | 'otp' | 'reset'
  const [identifier, setIdentifier] = useState('');
  const [otp, setOtp] = useState('');
  const [otpToken, setOtpToken] = useState('');
  const [resetToken, setResetToken] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [isLoading, setIsLoading] = useState(false);

  const handleRequestOtp = async () => {
    const cleanIdentifier = identifier.trim();
    if (!cleanIdentifier) {
      showToast('Please enter your username or email.', 'error');
      return;
    }

    setIsLoading(true);
    try {
      const res = await api.post('/api/auth/request_otp', {
        identifier: cleanIdentifier,
      });

      if (res.ok && res.data) {
        setOtpToken(res.data.otp_token || '');
        showToast(
          res.data.message || 'If that email exists, an OTP has been sent.',
          'success'
        );
        setStep('otp');
      } else {
        showToast(
          api.extractErrorMessage(res.data, res.error || 'Error requesting OTP.'),
          'error'
        );
      }
    } catch (_) {
      showToast('Connection error. Please check network.', 'error');
    } finally {
      setIsLoading(false);
    }
  };

  const handleVerifyOtp = async () => {
    const cleanIdentifier = identifier.trim();
    const cleanOtp = otp.trim();
    if (!cleanOtp) {
      showToast('Please enter the verification code.', 'error');
      return;
    }

    setIsLoading(true);
    try {
      const res = await api.post('/api/auth/verify_otp', {
        identifier: cleanIdentifier,
        otp: cleanOtp,
        otp_token: otpToken,
      });

      if (res.ok && res.data) {
        setResetToken(res.data.reset_token || '');
        showToast(res.data.message || 'OTP verified successfully.', 'success');
        setStep('reset');
      } else {
        showToast(
          api.extractErrorMessage(res.data, res.error || 'Error verifying OTP.'),
          'error'
        );
      }
    } catch (_) {
      showToast('Connection error. Please check network.', 'error');
    } finally {
      setIsLoading(false);
    }
  };

  const handleResetPassword = async () => {
    if (password !== confirmPassword) {
      showToast('Passwords do not match.', 'error');
      return;
    }

    const strengthError = checkPasswordStrength(password);
    if (strengthError) {
      showToast(strengthError, 'error');
      return;
    }

    setIsLoading(true);
    try {
      const res = await api.post('/api/auth/reset_password', {
        identifier: identifier.trim(),
        password,
        reset_token: resetToken,
      });

      if (res.ok) {
        showToast(
          res.data?.message || 'Password reset successfully!',
          'success'
        );
        navigation.goBack();
      } else {
        showToast(
          api.extractErrorMessage(res.data, res.error || 'Error updating password.'),
          'error'
        );
      }
    } catch (_) {
      showToast('Connection error. Please check network.', 'error');
    } finally {
      setIsLoading(false);
    }
  };

  const stepIndex = step === 'identifier' ? 1 : step === 'otp' ? 2 : 3;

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
              paddingTop: Math.max(insets.top, 24) + 8,
              paddingBottom: Math.max(insets.bottom, 20) + 24,
            },
          ]}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          <TouchableOpacity
            onPress={() => navigation.goBack()}
            style={styles.backRow}
            hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
          >
            <Ionicons name="arrow-back" size={20} color={theme.colors.text} />
            <Text style={[styles.backText, { color: theme.colors.text }]}>
              Back to Sign In
            </Text>
          </TouchableOpacity>

          <View style={styles.brandContainer}>
            <View style={styles.logoBadge}>
              <Ionicons name="key-outline" size={30} color={colors.primary} />
            </View>
            <Text style={[styles.brandTitle, { color: theme.colors.text }]}>
              Reset Password
            </Text>
            <Text style={[styles.brandSubtitle, { color: theme.colors.textMuted }]}>
              Step {stepIndex} of 3
            </Text>
          </View>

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
              {step === 'identifier'
                ? 'Account Recovery'
                : step === 'otp'
                ? 'Verify OTP Code'
                : 'Set New Password'}
            </Text>
            <Text style={[styles.formDescription, { color: theme.colors.textDim }]}>
              {step === 'identifier'
                ? 'Enter your registered username or email to receive a reset code.'
                : step === 'otp'
                ? `Enter the 6-digit verification code sent for ${identifier.trim()}.`
                : 'Choose a strong new password for your account.'}
            </Text>

            {step === 'identifier' && (
              <>
                <Input
                  testID="forgot-identifier-input"
                  label="Username or Email"
                  placeholder="username or owner@example.com"
                  value={identifier}
                  onChangeText={setIdentifier}
                  autoCapitalize="none"
                  keyboardType="default"
                  required
                  leftIcon={
                    <Ionicons name="person-outline" size={18} color={theme.colors.textDim} />
                  }
                />

                <Button
                  testID="forgot-send-code-btn"
                  title={isLoading ? 'Sending Code...' : 'Send Verification Code'}
                  onPress={handleRequestOtp}
                  loading={isLoading}
                  disabled={isLoading}
                  variant="primary"
                  size="lg"
                  style={styles.submitBtn}
                />
              </>
            )}

            {step === 'otp' && (
              <>
                <Input
                  testID="forgot-otp-input"
                  label="Verification Code (OTP)"
                  placeholder="123456"
                  value={otp}
                  onChangeText={setOtp}
                  keyboardType="number-pad"
                  autoCapitalize="none"
                  required
                  leftIcon={
                    <Ionicons name="shield-checkmark-outline" size={18} color={theme.colors.textDim} />
                  }
                />

                <Button
                  testID="forgot-verify-code-btn"
                  title={isLoading ? 'Verifying...' : 'Verify Code'}
                  onPress={handleVerifyOtp}
                  loading={isLoading}
                  disabled={isLoading}
                  variant="primary"
                  size="lg"
                  style={styles.submitBtn}
                />

                <TouchableOpacity
                  onPress={() => setStep('identifier')}
                  disabled={isLoading}
                  style={styles.secondaryAction}
                >
                  <Text style={[styles.secondaryActionText, { color: theme.colors.textMuted }]}>
                    ← Back to username or email
                  </Text>
                </TouchableOpacity>
              </>
            )}

            {step === 'reset' && (
              <>
                <Input
                  testID="forgot-new-password-input"
                  label="New Password"
                  placeholder="••••••••"
                  value={password}
                  onChangeText={setPassword}
                  secureTextEntry
                  autoCapitalize="none"
                  hint="8+ chars, 1 uppercase, 1 digit"
                  required
                  leftIcon={
                    <Ionicons name="lock-closed-outline" size={18} color={theme.colors.textDim} />
                  }
                />

                <Input
                  testID="forgot-confirm-password-input"
                  label="Confirm New Password"
                  placeholder="••••••••"
                  value={confirmPassword}
                  onChangeText={setConfirmPassword}
                  secureTextEntry
                  autoCapitalize="none"
                  required
                  leftIcon={
                    <Ionicons name="lock-closed-outline" size={18} color={theme.colors.textDim} />
                  }
                />

                <Button
                  testID="forgot-update-password-btn"
                  title={isLoading ? 'Updating...' : 'Update Password'}
                  onPress={handleResetPassword}
                  loading={isLoading}
                  disabled={isLoading}
                  variant="primary"
                  size="lg"
                  style={styles.submitBtn}
                />
              </>
            )}
          </View>

          <View style={styles.footerContainer}>
            <Text style={[styles.footerText, { color: theme.colors.textDim }]}>
              Remembered credentials?{' '}
              <Text
                style={{ color: colors.primary, fontWeight: '600' }}
                onPress={() => navigation.goBack()}
              >
                Sign In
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
  backRow: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    marginBottom: 20,
  },
  backText: {
    fontSize: 14,
    fontWeight: '600',
    marginLeft: 6,
  },
  brandContainer: {
    alignItems: 'center',
    marginBottom: 24,
  },
  logoBadge: {
    width: 60,
    height: 60,
    borderRadius: 18,
    backgroundColor: 'rgba(32, 178, 170, 0.12)',
    borderWidth: 1.5,
    borderColor: 'rgba(32, 178, 170, 0.3)',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 12,
  },
  brandTitle: {
    fontSize: 24,
    fontWeight: '800',
    letterSpacing: 0.3,
  },
  brandSubtitle: {
    fontSize: 12,
    marginTop: 4,
    fontWeight: '600',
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
  secondaryAction: {
    alignItems: 'center',
    paddingTop: 14,
  },
  secondaryActionText: {
    fontSize: 13,
    fontWeight: '500',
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
