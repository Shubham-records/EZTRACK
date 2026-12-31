import React, { useState, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../../context/ThemeContext';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import {
  api,
  isDeviceOnline,
  storeTokens,
  getRefreshToken,
} from '../../services/api';
import Input from '../../components/Input';
import Button from '../../components/Button';
import AccessDenied from '../../components/AccessDenied';
import { SettingsSubHeader } from './settingsShared';
import { colors } from '../../theme/colors';

const NO_INTERNET_MESSAGE =
  'No internet connection. Check your connection and try again.';

// Free space below the form, so that the button can always scroll above the keyboard.
const KEYBOARD_SCROLL_SPACE = 320;

const FIELD_TITLES = {
  gymName: 'Change Gym Name',
  username: 'Change Username',
  email: 'Change Email',
  password: 'Change Password',
};

function validatePassword(pwd) {
  if (!pwd || pwd.length < 8) {
    return 'Password must have 8 or more characters.';
  }
  if (!/[A-Z]/.test(pwd)) {
    return 'Password must include one uppercase letter.';
  }
  if (!/[0-9]/.test(pwd)) {
    return 'Password must include one digit.';
  }
  return null;
}

function validateUsername(name) {
  const clean = (name || '').trim();
  if (clean.length < 3 || clean.length > 50 || /[@\s]/.test(clean)) {
    return 'Username must be 3 to 50 characters, with no @ and no spaces.';
  }
  return null;
}

function validateEmail(email) {
  const clean = (email || '').trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) {
    return 'Enter a valid email address.';
  }
  return null;
}

function FormFeedback({ error, success, errorTestID, successTestID }) {
  if (error) {
    return (
      <View
        style={[
          styles.feedbackBox,
          { backgroundColor: colors.dangerBg, borderColor: 'rgba(239, 68, 68, 0.35)' },
        ]}
      >
        <Ionicons name="alert-circle" size={16} color={colors.danger} />
        <Text testID={errorTestID} style={[styles.feedbackText, { color: colors.danger }]}>
          {error}
        </Text>
      </View>
    );
  }
  if (success) {
    return (
      <View
        style={[
          styles.feedbackBox,
          { backgroundColor: colors.successBg, borderColor: 'rgba(16, 185, 129, 0.35)' },
        ]}
      >
        <Ionicons name="checkmark-circle" size={16} color={colors.success} />
        <Text testID={successTestID} style={[styles.feedbackText, { color: colors.success }]}>
          {success}
        </Text>
      </View>
    );
  }
  return null;
}

export default function MyAccountEditScreen({ navigation, route }) {
  const field = route?.params?.field;
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { currentUser, gymInfo, isPrimaryOwner, refreshProfile } = useAuth();
  const { showToast } = useToast();

  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);

  const [gymName, setGymName] = useState(
    currentUser?.gymname || gymInfo?.gymName || ''
  );
  const [gymNameError, setGymNameError] = useState('');
  const [gymNameSuccess, setGymNameSuccess] = useState('');

  const [usernamePassword, setUsernamePassword] = useState('');
  const [newUsername, setNewUsername] = useState(currentUser?.username || '');
  const [usernameError, setUsernameError] = useState('');
  const [usernameSuccess, setUsernameSuccess] = useState('');

  const [emailStep, setEmailStep] = useState('request');
  const [emailPassword, setEmailPassword] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [emailOtp, setEmailOtp] = useState('');
  const [emailOtpToken, setEmailOtpToken] = useState('');
  const [emailError, setEmailError] = useState('');
  const [emailSuccess, setEmailSuccess] = useState('');

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordError, setPasswordError] = useState('');
  const [passwordSuccess, setPasswordSuccess] = useState('');

  const newUsernameRef = useRef(null);
  const newEmailRef = useRef(null);
  const newPasswordRef = useRef(null);
  const confirmPasswordRef = useRef(null);

  const screenTitle = FIELD_TITLES[field] || 'My Account';
  const isValidField = ['gymName', 'username', 'email', 'password'].includes(field);

  const checkOnline = async (setError) => {
    const online = await isDeviceOnline();
    if (!online) {
      setError(NO_INTERNET_MESSAGE);
      showToast(NO_INTERNET_MESSAGE, 'error');
      return false;
    }
    return true;
  };

  const getApiError = (res, fallback) => {
    if (!res?.status) return NO_INTERNET_MESSAGE;
    return api.extractErrorMessage(res.data, res.error || fallback);
  };

  const handleSaveGymName = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setGymNameError('');
    setGymNameSuccess('');
    try {
      const cleanGymName = gymName.trim();
      if (!cleanGymName) {
        setGymNameError('Enter a gym name.');
        return;
      }
      if (!(await checkOnline(setGymNameError))) return;

      const res = await api.patch(
        '/api/auth/account/profile',
        { gymName: cleanGymName },
        { skipOfflineQueue: true }
      );
      if (res.ok) {
        showToast('Gym name updated.', 'success');
        await refreshProfile();
        if (navigation.isFocused()) navigation.goBack();
      } else {
        const msg = getApiError(res, 'Could not update gym name.');
        setGymNameError(msg);
        showToast(msg, 'error');
      }
    } catch (_) {
      setGymNameError(NO_INTERNET_MESSAGE);
      showToast(NO_INTERNET_MESSAGE, 'error');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const handleChangeUsername = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setUsernameError('');
    setUsernameSuccess('');
    try {
      if (!usernamePassword) {
        setUsernameError('Enter your current password.');
        return;
      }
      const userErr = validateUsername(newUsername);
      if (userErr) {
        setUsernameError(userErr);
        return;
      }
      const cleanNewUsername = newUsername.trim();
      const currentUsername = (currentUser?.username || '').trim();
      if (currentUsername && cleanNewUsername === currentUsername) {
        setUsernameError('Enter a different username.');
        return;
      }
      if (!(await checkOnline(setUsernameError))) return;

      const res = await api.post(
        '/api/auth/account/change-username',
        {
          currentPassword: usernamePassword,
          newUsername: cleanNewUsername,
        },
        { skipOfflineQueue: true }
      );
      if (res.ok) {
        showToast('Username updated.', 'success');
        await refreshProfile();
        if (navigation.isFocused()) navigation.goBack();
      } else {
        const msg = getApiError(res, 'Could not update username.');
        setUsernameError(msg);
        showToast(msg, 'error');
      }
    } catch (_) {
      setUsernameError(NO_INTERNET_MESSAGE);
      showToast(NO_INTERNET_MESSAGE, 'error');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const handleRequestEmailChange = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setEmailError('');
    setEmailSuccess('');
    try {
      if (!emailPassword) {
        setEmailError('Enter your current password.');
        return;
      }
      const emailErr = validateEmail(newEmail);
      if (emailErr) {
        setEmailError(emailErr);
        return;
      }
      if (!(await checkOnline(setEmailError))) return;

      const res = await api.post(
        '/api/auth/account/change-email/request',
        {
          currentPassword: emailPassword,
          newEmail: newEmail.trim(),
        },
        { skipOfflineQueue: true }
      );
      if (res.ok && res.data) {
        setEmailOtpToken(res.data.otp_token || '');
        setEmailPassword('');
        setEmailOtp('');
        setEmailStep('confirm');
        const msg = res.data.message || 'OTP sent to the new email.';
        setEmailSuccess(msg);
        showToast(msg, 'success');
      } else {
        const msg = getApiError(res, 'Could not send OTP.');
        setEmailError(msg);
        showToast(msg, 'error');
      }
    } catch (_) {
      setEmailError(NO_INTERNET_MESSAGE);
      showToast(NO_INTERNET_MESSAGE, 'error');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const handleConfirmEmailChange = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setEmailError('');
    setEmailSuccess('');
    try {
      const cleanOtp = emailOtp.trim();
      if (!cleanOtp) {
        setEmailError('Enter the OTP code.');
        return;
      }
      if (!emailOtpToken) {
        setEmailError('Request a new OTP code.');
        setEmailStep('request');
        return;
      }
      if (!(await checkOnline(setEmailError))) return;

      const res = await api.post(
        '/api/auth/account/change-email/confirm',
        {
          otp: cleanOtp,
          otp_token: emailOtpToken,
        },
        { skipOfflineQueue: true }
      );
      if (res.ok) {
        showToast('Email updated.', 'success');
        await refreshProfile();
        if (navigation.isFocused()) navigation.goBack();
      } else {
        const msg = getApiError(res, 'Could not confirm email.');
        setEmailError(msg);
        showToast(msg, 'error');
      }
    } catch (_) {
      setEmailError(NO_INTERNET_MESSAGE);
      showToast(NO_INTERNET_MESSAGE, 'error');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const handleChangePassword = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setPasswordError('');
    setPasswordSuccess('');
    try {
      if (!currentPassword) {
        setPasswordError('Enter your current password.');
        return;
      }
      const pwdErr = validatePassword(newPassword);
      if (pwdErr) {
        setPasswordError(pwdErr);
        return;
      }
      if (newPassword !== confirmPassword) {
        setPasswordError('Passwords do not match.');
        return;
      }
      if (!(await checkOnline(setPasswordError))) return;

      const refreshToken = await getRefreshToken();
      const res = await api.post(
        '/api/auth/account/change-password',
        {
          currentPassword,
          newPassword,
          refresh_token: refreshToken,
        },
        { skipOfflineQueue: true }
      );
      if (res.ok && res.data) {
        // Store the rotated tokens immediately so the active session stays signed in.
        await storeTokens({
          access_token: res.data.access_token,
          refresh_token: res.data.refresh_token,
          csrf_token: res.data.csrf_token,
        });
        showToast('Password updated.', 'success');
        await refreshProfile();
        if (navigation.isFocused()) navigation.goBack();
      } else {
        const msg = getApiError(res, 'Could not update password.');
        setPasswordError(msg);
        showToast(msg, 'error');
      }
    } catch (_) {
      setPasswordError(NO_INTERNET_MESSAGE);
      showToast(NO_INTERNET_MESSAGE, 'error');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  if (!isValidField || (!isPrimaryOwner && field !== 'password')) {
    return (
      <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
        <SettingsSubHeader
          title={screenTitle}
          onBack={() => navigation.goBack()}
          testIDPrefix="my-account-edit"
        />
        <AccessDenied detail="Only the primary owner can change this." />
      </View>
    );
  }

  const renderFooter = () => {
    if (field === 'gymName') {
      return (
        <>
          <FormFeedback
            error={gymNameError}
            success={gymNameSuccess}
            errorTestID="my-account-gym-name-error"
            successTestID="my-account-gym-name-success"
          />
          <Button
            testID="my-account-gym-name-submit-btn"
            title="Save Gym Name"
            loading={busy}
            disabled={busy}
            onPress={handleSaveGymName}
          />
        </>
      );
    }

    if (field === 'username') {
      return (
        <>
          <FormFeedback
            error={usernameError}
            success={usernameSuccess}
            errorTestID="my-account-username-error"
            successTestID="my-account-username-success"
          />
          <Button
            testID="my-account-username-submit-btn"
            title="Save Username"
            loading={busy}
            disabled={busy}
            onPress={handleChangeUsername}
          />
        </>
      );
    }

    if (field === 'email') {
      if (emailStep === 'request') {
        return (
          <>
            <FormFeedback
              error={emailError}
              success={emailSuccess}
              errorTestID="my-account-email-error"
              successTestID="my-account-email-success"
            />
            <Button
              testID="my-account-email-request-btn"
              title="Send OTP"
              loading={busy}
              disabled={busy}
              onPress={handleRequestEmailChange}
            />
          </>
        );
      }

      return (
        <>
          <FormFeedback
            error={emailError}
            success={emailSuccess}
            errorTestID="my-account-email-error"
            successTestID="my-account-email-success"
          />
          <Button
            testID="my-account-email-confirm-btn"
            title="Confirm Email"
            loading={busy}
            disabled={busy}
            onPress={handleConfirmEmailChange}
          />
          <TouchableOpacity
            testID="my-account-email-back-btn"
            disabled={busy}
            onPress={() => {
              setEmailStep('request');
              setEmailOtp('');
              setEmailError('');
              setEmailSuccess('');
            }}
            style={styles.secondaryLink}
          >
            <Text style={[styles.secondaryLinkText, { color: theme.colors.textMuted }]}>
              Use a different email
            </Text>
          </TouchableOpacity>
        </>
      );
    }

    return (
      <>
        <FormFeedback
          error={passwordError}
          success={passwordSuccess}
          errorTestID="my-account-password-error"
          successTestID="my-account-password-success"
        />
        <Button
          testID="my-account-password-submit-btn"
          title="Change Password"
          loading={busy}
          disabled={busy}
          onPress={handleChangePassword}
        />
      </>
    );
  };

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <SettingsSubHeader
        title={screenTitle}
        onBack={() => navigation.goBack()}
        testIDPrefix="my-account-edit"
      />

      {/* Android resizes the window for the keyboard. Do not add KeyboardAvoidingView: it adds the same space again and hides the fields. */}
      <ScrollView
        style={styles.flex}
        contentContainerStyle={[
          styles.scrollContent,
          { paddingBottom: KEYBOARD_SCROLL_SPACE + insets.bottom },
        ]}
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <View
          style={[
            styles.card,
            { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
          ]}
        >
          {field === 'gymName' && (
            <>
              <Text style={[styles.sectionDesc, { color: theme.colors.textDim }]}>
                This is the name of your account. The menu and the invoices show the branch name. Edit the branch in Settings to change that name.
              </Text>
              <Input
                testID="my-account-gym-name-input"
                label="Gym Name"
                placeholder="Enter gym name"
                value={gymName}
                onChangeText={(t) => {
                  setGymName(t);
                  if (gymNameError) setGymNameError('');
                  if (gymNameSuccess) setGymNameSuccess('');
                }}
                returnKeyType="done"
                onSubmitEditing={handleSaveGymName}
                editable={!busy}
                required
                containerStyle={{ marginBottom: 0 }}
              />
            </>
          )}

          {field === 'username' && (
            <>
              <Input
                testID="my-account-username-password-input"
                label="Current Password"
                placeholder="Enter current password"
                value={usernamePassword}
                onChangeText={(t) => {
                  setUsernamePassword(t);
                  if (usernameError) setUsernameError('');
                  if (usernameSuccess) setUsernameSuccess('');
                }}
                secureTextEntry
                autoCapitalize="none"
                returnKeyType="next"
                blurOnSubmit={false}
                onSubmitEditing={() => newUsernameRef.current?.focus?.()}
                editable={!busy}
                required
              />
              <Input
                ref={newUsernameRef}
                testID="my-account-username-input"
                label="New Username"
                placeholder="Enter new username"
                hint="3 to 50 characters, no @ and no spaces."
                value={newUsername}
                onChangeText={(t) => {
                  setNewUsername(t);
                  if (usernameError) setUsernameError('');
                  if (usernameSuccess) setUsernameSuccess('');
                }}
                autoCapitalize="none"
                returnKeyType="done"
                onSubmitEditing={handleChangeUsername}
                editable={!busy}
                required
                containerStyle={{ marginBottom: 0 }}
              />
            </>
          )}

          {field === 'email' && emailStep === 'request' && (
            <>
              <Input
                testID="my-account-email-password-input"
                label="Current Password"
                placeholder="Enter current password"
                value={emailPassword}
                onChangeText={(t) => {
                  setEmailPassword(t);
                  if (emailError) setEmailError('');
                  if (emailSuccess) setEmailSuccess('');
                }}
                secureTextEntry
                autoCapitalize="none"
                returnKeyType="next"
                blurOnSubmit={false}
                onSubmitEditing={() => newEmailRef.current?.focus?.()}
                editable={!busy}
                required
              />
              <Input
                ref={newEmailRef}
                testID="my-account-email-input"
                label="New Email"
                placeholder="owner@example.com"
                value={newEmail}
                onChangeText={(t) => {
                  setNewEmail(t);
                  if (emailError) setEmailError('');
                  if (emailSuccess) setEmailSuccess('');
                }}
                keyboardType="email-address"
                autoCapitalize="none"
                returnKeyType="done"
                onSubmitEditing={handleRequestEmailChange}
                editable={!busy}
                required
                containerStyle={{ marginBottom: 0 }}
              />
            </>
          )}

          {field === 'email' && emailStep === 'confirm' && (
            <>
              <Text style={[styles.stepHint, { color: theme.colors.textDim }]}>
                Enter the OTP sent to {newEmail.trim()}.
              </Text>
              <Input
                testID="my-account-email-otp-input"
                label="OTP Code"
                placeholder="123456"
                value={emailOtp}
                onChangeText={(t) => {
                  setEmailOtp(t);
                  if (emailError) setEmailError('');
                }}
                keyboardType="number-pad"
                autoCapitalize="none"
                returnKeyType="done"
                onSubmitEditing={handleConfirmEmailChange}
                editable={!busy}
                required
                containerStyle={{ marginBottom: 0 }}
              />
            </>
          )}

          {field === 'password' && (
            <>
              <Text style={[styles.sectionDesc, { color: theme.colors.textDim }]}>
                This signs out all other sessions.
              </Text>
              <Input
                testID="my-account-current-password-input"
                label="Current Password"
                placeholder="Enter current password"
                value={currentPassword}
                onChangeText={(t) => {
                  setCurrentPassword(t);
                  if (passwordError) setPasswordError('');
                  if (passwordSuccess) setPasswordSuccess('');
                }}
                secureTextEntry
                autoCapitalize="none"
                returnKeyType="next"
                blurOnSubmit={false}
                onSubmitEditing={() => newPasswordRef.current?.focus?.()}
                editable={!busy}
                required
              />
              <Input
                ref={newPasswordRef}
                testID="my-account-new-password-input"
                label="New Password"
                placeholder="Enter new password"
                hint="8 or more characters, 1 uppercase letter, 1 digit."
                value={newPassword}
                onChangeText={(t) => {
                  setNewPassword(t);
                  if (passwordError) setPasswordError('');
                  if (passwordSuccess) setPasswordSuccess('');
                }}
                secureTextEntry
                autoCapitalize="none"
                returnKeyType="next"
                blurOnSubmit={false}
                onSubmitEditing={() => confirmPasswordRef.current?.focus?.()}
                editable={!busy}
                required
              />
              <Input
                ref={confirmPasswordRef}
                testID="my-account-confirm-password-input"
                label="Confirm Password"
                placeholder="Confirm new password"
                value={confirmPassword}
                onChangeText={(t) => {
                  setConfirmPassword(t);
                  if (passwordError) setPasswordError('');
                  if (passwordSuccess) setPasswordSuccess('');
                }}
                secureTextEntry
                autoCapitalize="none"
                returnKeyType="done"
                onSubmitEditing={handleChangePassword}
                editable={!busy}
                required
                containerStyle={{ marginBottom: 0 }}
              />
            </>
          )}
        </View>

        <View style={styles.footer}>{renderFooter()}</View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  flex: {
    flex: 1,
  },
  scrollContent: {
    padding: 16,
  },
  card: {
    borderRadius: 16,
    padding: 18,
    borderWidth: 1,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.12,
    shadowRadius: 6,
    elevation: 3,
  },
  sectionDesc: {
    fontSize: 12,
    lineHeight: 17,
    marginBottom: 14,
  },
  stepHint: {
    fontSize: 12,
    lineHeight: 17,
    marginBottom: 12,
  },
  footer: {
    marginTop: 16,
  },
  feedbackBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 10,
    borderRadius: 10,
    borderWidth: 1,
    marginBottom: 12,
  },
  feedbackText: {
    flex: 1,
    fontSize: 12,
    fontWeight: '600',
    lineHeight: 17,
  },
  secondaryLink: {
    alignItems: 'center',
    paddingTop: 12,
  },
  secondaryLinkText: {
    fontSize: 13,
    fontWeight: '600',
  },
});
