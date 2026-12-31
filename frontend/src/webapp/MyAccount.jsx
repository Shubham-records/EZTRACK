"use client";
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  Building2,
  Check,
  ChevronRight,
  Eye,
  EyeOff,
  Info,
  KeyRound,
  Loader2,
  Mail,
  User,
} from 'lucide-react';
import { useToast } from '@/context/ToastContext';
import {
  api,
  clearSettingsCache,
  isPrimaryOwnerSession,
  storeAuthTokens,
} from '@/lib/api';

const inputClass =
  'w-full px-3.5 py-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-sm text-zinc-900 dark:text-white focus:border-primary focus:ring-2 focus:ring-primary/20 focus:outline-none transition-all';
const labelClass =
  'block text-xs font-bold text-zinc-500 dark:text-zinc-400 uppercase tracking-wider mb-1.5';
const cardClass =
  'bg-surface-light dark:bg-surface-dark p-4 sm:p-6 rounded-2xl border border-zinc-200 dark:border-zinc-800 shadow-soft';
const submitButtonClass =
  'w-full sm:w-auto inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-primary text-white text-sm font-semibold hover:bg-teal-700 disabled:opacity-50 transition-colors cursor-pointer';

function validateUsername(value) {
  const trimmed = value.trim();
  if (trimmed.length < 3 || trimmed.length > 50 || /[@\s]/.test(trimmed)) {
    return "Use 3 to 50 characters without '@' or spaces.";
  }
  return null;
}

function validatePassword(value) {
  if (!value || value.length < 8 || !/[A-Z]/.test(value) || !/[0-9]/.test(value)) {
    return 'Use 8 or more characters, 1 uppercase letter, and 1 digit.';
  }
  return null;
}

function PasswordInput({
  id,
  value,
  onChange,
  autoComplete,
  ariaLabel,
  placeholder = '••••••••',
  disabled = false,
}) {
  const [visible, setVisible] = useState(false);

  return (
    <div className="relative">
      <input
        id={id}
        type={visible ? 'text' : 'password'}
        value={value}
        onChange={onChange}
        autoComplete={autoComplete}
        aria-label={ariaLabel}
        placeholder={placeholder}
        disabled={disabled}
        required
        className={`${inputClass} pr-10`}
      />
      <button
        type="button"
        onClick={() => setVisible((prev) => !prev)}
        className="absolute right-3 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 transition-colors cursor-pointer"
        aria-label={visible ? 'Hide password' : 'Show password'}
      >
        {visible ? <EyeOff size={16} /> : <Eye size={16} />}
      </button>
    </div>
  );
}

function ProfileHeader({ user, roleLabel }) {
  const displayName = user?.fullName || user?.username || '-';
  const avatarLetter = displayName.trim().charAt(0).toUpperCase() || 'U';

  return (
    <section
      className="bg-surface-light dark:bg-surface-dark p-4 sm:p-5 rounded-2xl border border-zinc-200 dark:border-zinc-800 shadow-soft flex items-center gap-3.5"
      data-testid="profile-card"
      aria-label="Account profile"
    >
      <div
        className="w-11 h-11 rounded-full bg-primary/10 dark:bg-primary/20 text-primary font-bold text-lg flex items-center justify-center shrink-0"
        aria-hidden="true"
      >
        {avatarLetter}
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-base font-bold text-zinc-900 dark:text-white truncate">
          {displayName}
        </p>
        <span
          className="mt-1 inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-semibold bg-primary/10 dark:bg-primary/20 text-primary"
          data-testid="profile-role"
        >
          {roleLabel}
        </span>
      </div>
    </section>
  );
}

function AccountRow({
  icon: Icon,
  label,
  value,
  valueTestId,
  testId,
  ariaLabel,
  onClick,
}) {
  const content = (
    <>
      <div className="flex items-center gap-3 min-w-0 flex-1">
        <div className="w-9 h-9 rounded-xl bg-zinc-100 dark:bg-zinc-900 border border-zinc-200/80 dark:border-zinc-800 flex items-center justify-center text-primary shrink-0">
          <Icon size={18} />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-xs font-bold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
            {label}
          </p>
          <p
            className="text-sm font-semibold text-zinc-900 dark:text-white mt-0.5 break-all"
            data-testid={valueTestId}
          >
            {value}
          </p>
        </div>
      </div>
      {onClick && (
        <ChevronRight
          size={18}
          className="text-zinc-400 dark:text-zinc-500 shrink-0"
          aria-hidden="true"
        />
      )}
    </>
  );

  if (!onClick) {
    return (
      <div className="flex items-center justify-between gap-3 px-4 py-3.5" data-testid={testId}>
        {content}
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={onClick}
      data-testid={testId}
      aria-label={ariaLabel}
      className="w-full flex items-center justify-between gap-3 px-4 py-3.5 text-left hover:bg-zinc-50 dark:hover:bg-zinc-800/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary transition-colors cursor-pointer"
    >
      {content}
    </button>
  );
}

function AccountListView({
  titleRef,
  user,
  roleLabel,
  displayGymName,
  isPrimaryOwner,
  statusMessage,
  onOpenView,
}) {
  return (
    <div className="space-y-4">
      <div>
        <h1
          ref={titleRef}
          tabIndex={-1}
          className="text-2xl font-bold text-zinc-900 dark:text-white flex items-center gap-2.5 focus:outline-none"
        >
          <User className="text-primary w-6 h-6 shrink-0" />
          <span>My Account</span>
        </h1>
        <p className="text-sm text-zinc-500 dark:text-zinc-400 mt-1">
          View your account details and update your password.
        </p>
      </div>

      {statusMessage && (
        <div
          role="status"
          data-testid={statusMessage.testId}
          className="flex items-center gap-2 px-3.5 py-2.5 rounded-xl bg-green-50 dark:bg-green-950/40 border border-green-200 dark:border-green-800/60 text-xs font-medium text-green-700 dark:text-green-300"
        >
          <Check size={15} className="shrink-0" />
          <span>{statusMessage.text}</span>
        </div>
      )}

      <ProfileHeader user={user} roleLabel={roleLabel} />

      <div className="bg-surface-light dark:bg-surface-dark rounded-2xl border border-zinc-200 dark:border-zinc-800 shadow-soft divide-y divide-zinc-200 dark:divide-zinc-800 overflow-hidden">
        {isPrimaryOwner && (
          <AccountRow
            icon={Building2}
            label="Gym Name"
            value={displayGymName}
            valueTestId="profile-gym-name"
            testId="account-row-gym-name"
            ariaLabel="Change gym name"
            onClick={() => onOpenView('gymName')}
          />
        )}

        <AccountRow
          icon={User}
          label="Username"
          value={user?.username || '-'}
          valueTestId="profile-username"
          testId="account-row-username"
          ariaLabel={isPrimaryOwner ? 'Change username' : undefined}
          onClick={isPrimaryOwner ? () => onOpenView('username') : undefined}
        />

        <AccountRow
          icon={Mail}
          label="Email"
          value={(user?.loginEmail === undefined ? user?.email : user.loginEmail) || '-'}
          valueTestId="profile-email"
          testId="account-row-email"
          ariaLabel={isPrimaryOwner ? 'Change email' : undefined}
          onClick={isPrimaryOwner ? () => onOpenView('email') : undefined}
        />

        <AccountRow
          icon={KeyRound}
          label="Password"
          value="••••••••"
          testId="account-row-password"
          ariaLabel="Change password"
          onClick={() => onOpenView('password')}
        />
      </div>

      {!isPrimaryOwner && (
        <div
          className="flex items-start gap-2.5 px-3.5 py-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-xs text-zinc-600 dark:text-zinc-300"
          data-testid="readonly-account-notice"
        >
          <Info className="w-4 h-4 text-primary shrink-0 mt-0.5" />
          <span>Ask the owner or a manager to change your username or email.</span>
        </div>
      )}
    </div>
  );
}

function SubPageLayout({ title, titleRef, onBack, backDisabled, children }) {
  return (
    <div className="space-y-4">
      <button
        type="button"
        onClick={onBack}
        disabled={backDisabled}
        data-testid="account-back"
        aria-label="Back to My Account"
        className="inline-flex items-center gap-1.5 text-sm font-semibold text-zinc-600 dark:text-zinc-300 hover:text-zinc-900 dark:hover:text-white px-2.5 py-1.5 -ml-2.5 rounded-xl hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-50 transition-colors cursor-pointer"
      >
        <ArrowLeft size={16} />
        <span>Back</span>
      </button>

      <h1
        ref={titleRef}
        tabIndex={-1}
        className="text-xl sm:text-2xl font-bold text-zinc-900 dark:text-white focus:outline-none"
      >
        {title}
      </h1>

      {children}
    </div>
  );
}

function GymNameForm({ gymName, onChangeGymName, busy, error, onSubmit }) {
  return (
    <form onSubmit={onSubmit} className={`${cardClass} space-y-4`} data-testid="gym-name-form">
      <div>
        <label htmlFor="account-gym-name" className={labelClass}>
          Gym Name
        </label>
        <input
          id="account-gym-name"
          type="text"
          autoComplete="organization"
          aria-label="Gym name"
          value={gymName}
          onChange={(e) => onChangeGymName(e.target.value)}
          disabled={busy}
          required
          className={inputClass}
          placeholder="Enter gym name"
        />
        <p className="mt-1.5 text-xs text-zinc-500 dark:text-zinc-400">
          This is the name of your account. The menu and the invoices show the branch name. To change that name, edit the branch in Settings.
        </p>
      </div>

      {error && (
        <p className="text-xs text-red-600 dark:text-red-400" data-testid="gym-name-error" role="alert">
          {error}
        </p>
      )}

      <button
        type="submit"
        disabled={busy}
        aria-label="Save gym name"
        className={submitButtonClass}
      >
        {busy ? <Loader2 size={16} className="animate-spin" /> : <Check size={16} />}
        <span>{busy ? 'Saving...' : 'Save Gym Name'}</span>
      </button>
    </form>
  );
}

function UsernameForm({
  newUsername,
  onChangeUsername,
  usernamePassword,
  onChangePassword,
  busy,
  error,
  onSubmit,
}) {
  return (
    <form onSubmit={onSubmit} className={`${cardClass} space-y-4`} data-testid="username-form">
      <div>
        <label htmlFor="account-new-username" className={labelClass}>
          New Username
        </label>
        <input
          id="account-new-username"
          type="text"
          autoComplete="username"
          aria-label="New username"
          value={newUsername}
          onChange={(e) => onChangeUsername(e.target.value)}
          disabled={busy}
          required
          className={inputClass}
          placeholder="Enter new username"
        />
        <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">
          Use 3 to 50 characters without &apos;@&apos; or spaces.
        </p>
      </div>

      <div>
        <label htmlFor="account-username-password" className={labelClass}>
          Current Password
        </label>
        <PasswordInput
          id="account-username-password"
          value={usernamePassword}
          onChange={(e) => onChangePassword(e.target.value)}
          autoComplete="current-password"
          ariaLabel="Current password for username change"
          disabled={busy}
        />
      </div>

      {error && (
        <p className="text-xs text-red-600 dark:text-red-400" data-testid="username-error" role="alert">
          {error}
        </p>
      )}

      <button
        type="submit"
        disabled={busy}
        aria-label="Change username"
        className={submitButtonClass}
      >
        {busy ? <Loader2 size={16} className="animate-spin" /> : <Check size={16} />}
        <span>{busy ? 'Updating...' : 'Update Username'}</span>
      </button>
    </form>
  );
}

function EmailForm({
  step,
  newEmail,
  onChangeEmail,
  emailPassword,
  onChangePassword,
  otp,
  onChangeOtp,
  busy,
  error,
  otpNotice,
  onRequestSubmit,
  onConfirmSubmit,
  onChangeAddress,
}) {
  if (step === 1) {
    return (
      <form onSubmit={onRequestSubmit} className={`${cardClass} space-y-4`} data-testid="email-form">
        <p className="text-xs text-zinc-500 dark:text-zinc-400">
          Enter your current password and new email to get a code.
        </p>

        <div>
          <label htmlFor="account-new-email" className={labelClass}>
            New Email
          </label>
          <input
            id="account-new-email"
            type="email"
            autoComplete="email"
            aria-label="New email"
            value={newEmail}
            onChange={(e) => onChangeEmail(e.target.value)}
            disabled={busy}
            required
            className={inputClass}
            placeholder="you@example.com"
          />
        </div>

        <div>
          <label htmlFor="account-email-password" className={labelClass}>
            Current Password
          </label>
          <PasswordInput
            id="account-email-password"
            value={emailPassword}
            onChange={(e) => onChangePassword(e.target.value)}
            autoComplete="current-password"
            ariaLabel="Current password for email change"
            disabled={busy}
          />
        </div>

        {error && (
          <p className="text-xs text-red-600 dark:text-red-400" data-testid="email-error" role="alert">
            {error}
          </p>
        )}

        <button
          type="submit"
          disabled={busy}
          aria-label="Send email verification code"
          className={submitButtonClass}
        >
          {busy ? <Loader2 size={16} className="animate-spin" /> : <Mail size={16} />}
          <span>{busy ? 'Sending...' : 'Send Code'}</span>
        </button>
      </form>
    );
  }

  return (
    <form onSubmit={onConfirmSubmit} className={`${cardClass} space-y-4`} data-testid="email-otp-form">
      <p className="text-xs text-zinc-500 dark:text-zinc-400">
        Enter the 6-digit code sent to{' '}
        <span className="font-semibold text-zinc-800 dark:text-zinc-200 break-all">{newEmail}</span>.
      </p>

      {otpNotice && (
        <p className="text-xs text-green-600 dark:text-green-400" role="status">
          {otpNotice}
        </p>
      )}

      <div>
        <label htmlFor="account-email-otp" className={labelClass}>
          Verification Code
        </label>
        <input
          id="account-email-otp"
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          aria-label="Verification code"
          value={otp}
          onChange={(e) => onChangeOtp(e.target.value)}
          disabled={busy}
          required
          className={`${inputClass} font-mono tracking-widest`}
          placeholder="123456"
        />
      </div>

      {error && (
        <p className="text-xs text-red-600 dark:text-red-400" data-testid="email-error" role="alert">
          {error}
        </p>
      )}

      <div className="flex flex-col sm:flex-row sm:items-center gap-3">
        <button
          type="submit"
          disabled={busy}
          aria-label="Confirm new email"
          className={submitButtonClass}
        >
          {busy ? <Loader2 size={16} className="animate-spin" /> : <Check size={16} />}
          <span>{busy ? 'Confirming...' : 'Confirm Email'}</span>
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={onChangeAddress}
          aria-label="Change email address"
          className="px-3 py-2 rounded-xl text-xs font-semibold text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors cursor-pointer"
        >
          Change email address
        </button>
      </div>
    </form>
  );
}

function PasswordForm({
  currentPassword,
  onChangeCurrentPassword,
  newPassword,
  onChangeNewPassword,
  confirmPassword,
  onChangeConfirmPassword,
  busy,
  error,
  onSubmit,
}) {
  return (
    <form onSubmit={onSubmit} className={`${cardClass} space-y-4`} data-testid="password-form">
      <div>
        <label htmlFor="account-current-password" className={labelClass}>
          Current Password
        </label>
        <PasswordInput
          id="account-current-password"
          value={currentPassword}
          onChange={(e) => onChangeCurrentPassword(e.target.value)}
          autoComplete="current-password"
          ariaLabel="Current password"
          disabled={busy}
        />
      </div>

      <div>
        <label htmlFor="account-new-password" className={labelClass}>
          New Password
        </label>
        <PasswordInput
          id="account-new-password"
          value={newPassword}
          onChange={(e) => onChangeNewPassword(e.target.value)}
          autoComplete="new-password"
          ariaLabel="New password"
          disabled={busy}
        />
      </div>

      <div>
        <label htmlFor="account-confirm-password" className={labelClass}>
          Confirm Password
        </label>
        <PasswordInput
          id="account-confirm-password"
          value={confirmPassword}
          onChange={(e) => onChangeConfirmPassword(e.target.value)}
          autoComplete="new-password"
          ariaLabel="Confirm new password"
          disabled={busy}
        />
      </div>

      <p className="text-xs text-zinc-500 dark:text-zinc-400">
        Use 8 or more characters, 1 uppercase letter, and 1 digit.
      </p>

      {error && (
        <p className="text-xs text-red-600 dark:text-red-400" data-testid="password-error" role="alert">
          {error}
        </p>
      )}

      <button
        type="submit"
        disabled={busy}
        aria-label="Change password"
        className={submitButtonClass}
      >
        {busy ? <Loader2 size={16} className="animate-spin" /> : <Check size={16} />}
        <span>{busy ? 'Updating...' : 'Change Password'}</span>
      </button>
    </form>
  );
}

export default function MyAccount() {
  const { showToast } = useToast();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [user, setUser] = useState(null);
  const [view, setView] = useState('list');
  const [statusMessage, setStatusMessage] = useState(null);

  const listTitleRef = useRef(null);
  const subPageTitleRef = useRef(null);
  const didNavigateRef = useRef(false);

  // Gym name form state
  const [gymName, setGymName] = useState('');
  const [gymBusy, setGymBusy] = useState(false);
  const [gymError, setGymError] = useState('');

  // Username form state
  const [newUsername, setNewUsername] = useState('');
  const [usernamePassword, setUsernamePassword] = useState('');
  const [usernameBusy, setUsernameBusy] = useState(false);
  const [usernameError, setUsernameError] = useState('');

  // Email two-step form state
  const [emailStep, setEmailStep] = useState(1);
  const [newEmail, setNewEmail] = useState('');
  const [emailPassword, setEmailPassword] = useState('');
  const [otp, setOtp] = useState('');
  const [otpToken, setOtpToken] = useState('');
  const [emailBusy, setEmailBusy] = useState(false);
  const [emailError, setEmailError] = useState('');
  const [emailOtpNotice, setEmailOtpNotice] = useState('');

  // Password form state
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordBusy, setPasswordBusy] = useState(false);
  const [passwordError, setPasswordError] = useState('');

  const loadAccount = useCallback(async () => {
    setLoadError('');
    try {
      const res = await api.get('/api/auth/me', { skipCache: true, cache: 'no-store' });
      if (!res.ok || !res.data) {
        setLoadError(api.extractErrorMessage(res.data, 'Could not load account details.'));
        return;
      }
      setUser(res.data);
      setGymName(res.data.gymname || res.data.gymName || '');
    } catch (e) {
      setLoadError('Could not load account details.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAccount();
  }, [loadAccount]);

  // Focus the page title after view or email step changes.
  useEffect(() => {
    if (!didNavigateRef.current) return;
    if (view === 'list') {
      listTitleRef.current?.focus();
    } else {
      subPageTitleRef.current?.focus();
    }
  }, [view, emailStep]);

  const notifyAccountUpdated = async () => {
    clearSettingsCache();
    await loadAccount();
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('ezt-account-updated'));
    }
  };

  // Clear form inputs, errors, and all password and OTP fields.
  const resetForms = (targetUser = user) => {
    setGymName(targetUser?.gymname || targetUser?.gymName || '');
    setGymError('');

    setNewUsername('');
    setUsernamePassword('');
    setUsernameError('');

    setEmailStep(1);
    setNewEmail('');
    setEmailPassword('');
    setOtp('');
    setOtpToken('');
    setEmailError('');
    setEmailOtpNotice('');

    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setPasswordError('');
  };

  const openView = (nextView) => {
    didNavigateRef.current = true;
    resetForms();
    setStatusMessage(null);
    setView(nextView);
  };

  const goBackToList = (nextStatus = null, targetUser = user) => {
    didNavigateRef.current = true;
    resetForms(targetUser);
    setStatusMessage(nextStatus);
    setView('list');
  };

  const isPrimaryOwner = user?.role === 'OWNER' && isPrimaryOwnerSession();

  const handleGymNameSubmit = async (e) => {
    e.preventDefault();
    if (gymBusy) return;
    setGymError('');

    const trimmed = gymName.trim();
    if (!trimmed) {
      setGymError('Enter a gym name.');
      return;
    }

    setGymBusy(true);
    try {
      const res = await api.patch('/api/auth/account/profile', { gymName: trimmed });
      if (res.ok) {
        await notifyAccountUpdated();
        showToast('Gym name updated.', 'success');
        goBackToList({ text: 'Gym name updated.', testId: 'gym-name-success' });
      } else {
        setGymError(api.extractErrorMessage(res.data, 'Could not update gym name.'));
      }
    } catch (err) {
      setGymError(err?.message || 'Could not update gym name.');
    } finally {
      setGymBusy(false);
    }
  };

  const handleUsernameSubmit = async (e) => {
    e.preventDefault();
    if (usernameBusy) return;
    setUsernameError('');

    const usernameCheck = validateUsername(newUsername);
    if (usernameCheck) {
      setUsernameError(usernameCheck);
      return;
    }

    setUsernameBusy(true);
    try {
      const res = await api.post('/api/auth/account/change-username', {
        currentPassword: usernamePassword,
        newUsername: newUsername.trim(),
      });
      if (res.ok) {
        await notifyAccountUpdated();
        showToast('Username updated.', 'success');
        goBackToList({ text: 'Username updated.', testId: 'username-success' });
      } else {
        setUsernameError(api.extractErrorMessage(res.data, 'Could not change username.'));
      }
    } catch (err) {
      setUsernameError(err?.message || 'Could not change username.');
    } finally {
      setUsernameBusy(false);
    }
  };

  const handleEmailRequestSubmit = async (e) => {
    e.preventDefault();
    if (emailBusy) return;
    setEmailError('');
    setEmailOtpNotice('');

    const trimmedEmail = newEmail.trim();
    if (!trimmedEmail) {
      setEmailError('Enter a new email.');
      return;
    }

    setEmailBusy(true);
    try {
      const res = await api.post('/api/auth/account/change-email/request', {
        currentPassword: emailPassword,
        newEmail: trimmedEmail,
      });
      if (res.ok && res.data?.otp_token) {
        setOtpToken(res.data.otp_token);
        setEmailPassword('');
        setOtp('');
        setEmailOtpNotice(res.data.message || 'Verification code sent.');
        didNavigateRef.current = true;
        setEmailStep(2);
      } else {
        setEmailError(api.extractErrorMessage(res.data, 'Could not send verification code.'));
      }
    } catch (err) {
      setEmailError(err?.message || 'Could not send verification code.');
    } finally {
      setEmailBusy(false);
    }
  };

  const handleEmailConfirmSubmit = async (e) => {
    e.preventDefault();
    if (emailBusy) return;
    setEmailError('');

    const trimmedOtp = otp.trim();
    if (!trimmedOtp) {
      setEmailError('Enter the verification code.');
      return;
    }

    setEmailBusy(true);
    try {
      const res = await api.post('/api/auth/account/change-email/confirm', {
        otp: trimmedOtp,
        otp_token: otpToken,
      });
      if (res.ok) {
        await notifyAccountUpdated();
        showToast('Email updated.', 'success');
        goBackToList({ text: 'Email updated.', testId: 'email-success' });
      } else {
        setEmailError(api.extractErrorMessage(res.data, 'Could not confirm email.'));
      }
    } catch (err) {
      setEmailError(err?.message || 'Could not confirm email.');
    } finally {
      setEmailBusy(false);
    }
  };

  const handleChangeEmailAddress = () => {
    didNavigateRef.current = true;
    setEmailStep(1);
    setOtp('');
    setOtpToken('');
    setEmailPassword('');
    setEmailError('');
    setEmailOtpNotice('');
  };

  const handlePasswordSubmit = async (e) => {
    e.preventDefault();
    if (passwordBusy) return;
    setPasswordError('');

    if (newPassword !== confirmPassword) {
      setPasswordError('New passwords do not match.');
      return;
    }

    const passwordCheck = validatePassword(newPassword);
    if (passwordCheck) {
      setPasswordError(passwordCheck);
      return;
    }

    setPasswordBusy(true);
    try {
      const refresh_token =
        typeof window !== 'undefined' ? localStorage.getItem('ezt_refresh_token') || '' : '';
      const res = await api.post('/api/auth/account/change-password', {
        currentPassword,
        newPassword,
        refresh_token,
      });
      if (res.ok) {
        // Store the rotated tokens so the active session stays signed in.
        storeAuthTokens(res.data);
        showToast('Password updated.', 'success');
        goBackToList({ text: 'Password updated.', testId: 'password-success' });
      } else {
        setPasswordError(api.extractErrorMessage(res.data, 'Could not change password.'));
      }
    } catch (err) {
      setPasswordError(err?.message || 'Could not change password.');
    } finally {
      setPasswordBusy(false);
    }
  };

  if (loading) {
    return (
      <div className="flex justify-center items-center h-64">
        <Loader2 className="animate-spin text-primary w-8 h-8" />
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="max-w-xl mx-auto py-2 sm:py-4">
        <div className={cardClass} role="alert">
          <p className="text-sm text-red-600 dark:text-red-400">{loadError}</p>
        </div>
      </div>
    );
  }

  const displayGymName = user?.gymname || user?.gymName || '-';
  const roleLabel = isPrimaryOwner
    ? 'OWNER (Primary)'
    : user?.role === 'OWNER'
      ? 'OWNER (Co-owner)'
      : user?.role || '-';

  const subPageTitles = {
    gymName: 'Change Gym Name',
    username: 'Change Username',
    email: emailStep === 1 ? 'Change Email' : 'Confirm New Email',
    password: 'Change Password',
  };

  const anyBusy = gymBusy || usernameBusy || emailBusy || passwordBusy;

  return (
    <div className="max-w-xl mx-auto py-2 sm:py-4" data-testid="my-account-page">
      {view === 'list' && (
        <AccountListView
          titleRef={listTitleRef}
          user={user}
          roleLabel={roleLabel}
          displayGymName={displayGymName}
          isPrimaryOwner={isPrimaryOwner}
          statusMessage={statusMessage}
          onOpenView={openView}
        />
      )}

      {view !== 'list' && (
        <SubPageLayout
          title={subPageTitles[view]}
          titleRef={subPageTitleRef}
          onBack={() => goBackToList(null)}
          backDisabled={anyBusy}
        >
          {view === 'gymName' && isPrimaryOwner && (
            <GymNameForm
              gymName={gymName}
              onChangeGymName={setGymName}
              busy={gymBusy}
              error={gymError}
              onSubmit={handleGymNameSubmit}
            />
          )}

          {view === 'username' && isPrimaryOwner && (
            <UsernameForm
              newUsername={newUsername}
              onChangeUsername={setNewUsername}
              usernamePassword={usernamePassword}
              onChangePassword={setUsernamePassword}
              busy={usernameBusy}
              error={usernameError}
              onSubmit={handleUsernameSubmit}
            />
          )}

          {view === 'email' && isPrimaryOwner && (
            <EmailForm
              step={emailStep}
              newEmail={newEmail}
              onChangeEmail={setNewEmail}
              emailPassword={emailPassword}
              onChangePassword={setEmailPassword}
              otp={otp}
              onChangeOtp={setOtp}
              busy={emailBusy}
              error={emailError}
              otpNotice={emailOtpNotice}
              onRequestSubmit={handleEmailRequestSubmit}
              onConfirmSubmit={handleEmailConfirmSubmit}
              onChangeAddress={handleChangeEmailAddress}
            />
          )}

          {view === 'password' && (
            <PasswordForm
              currentPassword={currentPassword}
              onChangeCurrentPassword={setCurrentPassword}
              newPassword={newPassword}
              onChangeNewPassword={setNewPassword}
              confirmPassword={confirmPassword}
              onChangeConfirmPassword={setConfirmPassword}
              busy={passwordBusy}
              error={passwordError}
              onSubmit={handlePasswordSubmit}
            />
          )}
        </SubPageLayout>
      )}
    </div>
  );
}
