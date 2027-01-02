"use client";
import React, { useState, useEffect } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import axios from "axios";
import { motion } from "motion/react";
import { 
  Eye, 
  EyeOff, 
  ArrowLeft,
  KeyRound,
  Check,
  Info,
  AlertTriangle
} from "lucide-react";
import { useToast } from "@/context/ToastContext";
import { attemptRefresh, clearClientSession, getSessionRole, storeAuthTokens } from "@/lib/api";

const api = axios.create({
  baseURL: process.env.NEXT_PUBLIC_API_URL,
  withCredentials: true,
});

function getErrorMessage(err, fallback = "An error occurred.") {
  if (err.response && err.response.data && err.response.data.detail) {
    const detail = err.response.data.detail;
    if (typeof detail === "string") return detail;
    if (Array.isArray(detail)) return detail.map(d => d.msg || JSON.stringify(d)).join(", ");
    if (typeof detail === "object") return JSON.stringify(detail);
  }
  return err.message || fallback;
}

function checkPasswordStrength(password) {
  if (!password || password.length < 8) {
    return "Password must be at least 8 characters long.";
  }
  if (!/[A-Z]/.test(password)) {
    return "Password must contain at least one uppercase letter.";
  }
  if (!/[0-9]/.test(password)) {
    return "Password must contain at least one digit.";
  }
  return null;
}

const containerVariants = {
  hidden: { opacity: 0 },
  visible: {
    opacity: 1,
    transition: {
      staggerChildren: 0.15,
      delayChildren: 0.2,
    },
  },
};

const childVariants = {
  hidden: { opacity: 0, y: 10 },
  visible: {
    opacity: 1,
    y: 0,
    transition: {
      duration: 0.5,
    },
  },
};

/* ==========================================================================
   Reusable Auth Components
   ========================================================================== */

export function StepItem({ number, text, active = false }) {
  return (
    <div
      className={`flex items-center gap-3.5 px-4 py-3 rounded-2xl transition-all ${
        active
          ? "bg-white text-black border border-white"
          : "bg-brand-gray text-white border-none"
      }`}
    >
      <div
        className={`w-6 h-6 rounded-full flex items-center justify-center text-xs font-semibold shrink-0 ${
          active ? "bg-black text-white" : "bg-white/10 text-white/40"
        }`}
      >
        {number}
      </div>
      <span className="text-sm font-medium tracking-tight">{text}</span>
    </div>
  );
}

export function SocialButton({ icon: Icon, label, onClick }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex items-center justify-center gap-2.5 h-12 w-full bg-black border border-white/10 rounded-xl hover:bg-white/5 text-sm font-medium text-white transition-all cursor-pointer"
    >
      <Icon size={18} className="text-white" />
      <span>{label}</span>
    </button>
  );
}

export function InputGroup({
  label,
  placeholder,
  type = "text",
  value,
  onChange,
  required,
  name,
  readOnly,
}) {
  return (
    <div className="space-y-1.5 w-full">
      <label className="text-sm font-medium text-white block">
        {label}
      </label>
      <input
        type={type}
        name={name}
        placeholder={placeholder}
        value={value}
        onChange={onChange}
        required={required}
        readOnly={readOnly}
        className="bg-brand-gray border-none rounded-xl h-11 px-4 text-white placeholder:text-white/20 focus:ring-2 focus:ring-white/20 outline-none w-full transition-all"
      />
    </div>
  );
}

/* ==========================================================================
   Left Column Hero Video Component (Pure Video, No Overlays)
   ========================================================================== */

function AuthHeroColumn({
  title = "Welcome to EZTRACK",
  subtitle = "Manage admissions, turnstiles, and gym billing seamlessly.",
  step = 1,
}) {
  return (
    <div className="hidden lg:flex w-[52%] relative flex-col items-center justify-center px-12 rounded-3xl overflow-hidden shadow-2xl h-full">
      {/* Background Compressed WebP Image (extracted from video) */}
      <img
        src="/assets/auth-hero.webp"
        alt="Authentication Hero"
        className="absolute inset-0 w-full h-full object-cover"
      />

      {/* Hero Content Container — In middle of height */}
      <motion.div
        variants={containerVariants}
        initial="hidden"
        animate="visible"
        className="z-10 w-full max-w-xs space-y-8"
      >
        {/* Heading Block */}
        <motion.div variants={childVariants} className="space-y-2 text-center">
          <h2 className="text-4xl font-medium tracking-tight whitespace-nowrap text-white">
            {title}
          </h2>
          <p className="text-white/60 text-sm leading-relaxed px-4">
            {subtitle}
          </p>
        </motion.div>
      </motion.div>
    </div>
  );
}

function AuthFormPanel({ children }) {
  return (
    <div className="flex-1 min-w-0 flex flex-col py-4 sm:py-6 px-4 sm:px-12 lg:px-16 xl:px-24 overflow-y-auto overflow-x-hidden lg:overflow-y-auto">
      <div className="w-full flex items-center justify-start shrink-0 pb-6 lg:pb-4">
        <Link
          href="/"
          className="group inline-flex items-center gap-2 px-3 py-1.5 rounded-xl bg-white/5 border border-white/10 text-sm font-medium text-white/80 hover:text-white hover:bg-white/10 hover:border-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white/40 transition-all max-w-full"
        >
          <ArrowLeft
            size={16}
            aria-hidden="true"
            className="shrink-0 transition-transform group-hover:-translate-x-0.5"
          />
          <span>Back to website</span>
        </Link>
      </div>
      <div className="flex-1 flex items-center justify-center w-full">
        {children}
      </div>
    </div>
  );
}

function usePublicMaintenance() {
  const [maintenance, setMaintenance] = useState(null);

  useEffect(() => {
    let active = true;
    const rawApiUrl = process.env.NEXT_PUBLIC_API_URL || "";
    const baseUrl = rawApiUrl.endsWith("/") ? rawApiUrl.slice(0, -1) : rawApiUrl;
    fetch(`${baseUrl}/api/public/maintenance`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (active && data) setMaintenance(data);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  return maintenance;
}

function MaintenanceNoticeBanners({ maintenance }) {
  if (!maintenance?.noticeVisible && !maintenance?.restrictInEffect) {
    return null;
  }
  return (
    <div className="space-y-2.5">
      {maintenance?.noticeVisible && (
        <div
          data-testid="login-maintenance-notice"
          role="status"
          className="flex items-start gap-3 px-4 py-3 rounded-xl border border-blue-400/30 bg-blue-500/10 text-blue-200 text-sm"
        >
          <Info size={18} className="shrink-0 mt-0.5 text-blue-400" />
          <p className="leading-snug">
            {maintenance.noticeMessage || "Scheduled platform maintenance notice."}
          </p>
        </div>
      )}
      {maintenance?.restrictInEffect && (
        <div
          data-testid="login-maintenance-restrict"
          role="alert"
          className="flex items-start gap-3 px-4 py-3 rounded-xl border border-amber-400/30 bg-amber-500/10 text-amber-200 text-sm"
        >
          <AlertTriangle size={18} className="shrink-0 mt-0.5 text-amber-400" />
          <p className="leading-snug">
            {maintenance.restrictMessage
              ? `${maintenance.restrictMessage} (Operations are paused for maintenance; logins still work.)`
              : "Operations are paused for maintenance. You can still sign in."}
          </p>
        </div>
      )}
    </div>
  );
}

/* ==========================================================================
   EZTRACK Sign Up Form
   ========================================================================== */

export function Signupform() {
  const [GYMNAME, setGYMNAME] = useState("");
  const [EMAILID, setEMAILID] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [otp, setOtp] = useState("");
  const [otpToken, setOtpToken] = useState("");
  const [showOtpInput, setShowOtpInput] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const maintenance = usePublicMaintenance();
  const router = useRouter();
  const { showToast } = useToast();

  useEffect(() => {
    const token = localStorage.getItem("eztracker_jwt_access_control_token");
    if (token) {
      router.push(getSessionRole() === "superadmin" ? "/superadmin" : "/webapp");
    }
  }, [router]);

  const usernameHasInvalidChars = /[@\s]/.test(username);

  async function handleRequestSignupOtp(event) {
    event.preventDefault();
    if (usernameHasInvalidChars) {
      showToast("Username cannot contain '@' or spaces.", "error");
      return;
    }
    const passwordError = checkPasswordStrength(password);
    if (passwordError) {
      showToast(passwordError, "error");
      return;
    }
    setIsLoading(true);
    try {
      const response = await api.post("/api/auth/request_signup_otp", {
        email: EMAILID,
      });
      showToast(response.data.message || "Verification code sent to your email.", "success");
      setOtpToken(response.data.otp_token);
      setShowOtpInput(true);
    } catch (err) {
      console.error(err);
      showToast(getErrorMessage(err, "Failed to send OTP."), "error");
    } finally {
      setIsLoading(false);
    }
  }

  async function handleVerifySignup(event) {
    event.preventDefault();
    if (usernameHasInvalidChars) {
      showToast("Username cannot contain '@' or spaces.", "error");
      return;
    }
    const passwordError = checkPasswordStrength(password);
    if (passwordError) {
      showToast(passwordError, "error");
      return;
    }
    setIsLoading(true);
    try {
      const response = await api.post(
        "/api/auth/signup",
        { username, password, GYMNAME, EMAILID, otp: otp || "000000", otp_token: otpToken || "dummy" }
      );

      showToast(response.data.message || response.data || "Registration successful! Welcome to EZTRACK.", "success");
      router.push("/login");
    } catch (err) {
      console.error(err);
      showToast(getErrorMessage(err, "Signup failed."), "error");
    } finally {
      setIsLoading(false);
    }
  }

  return (
    <main className="flex min-h-screen w-full bg-black selection:bg-white/30 p-2 transition-all duration-500 lg:h-screen lg:overflow-hidden lg:p-4 font-sans text-white antialiased">
      {/* Left Column (Hero & Background Image) */}
      <AuthHeroColumn
        title="Welcome to EZTRACK"
        subtitle="Manage admissions, turnstiles, and gym billing seamlessly."
        step={showOtpInput ? 2 : 1}
      />

      {/* Right Column (Sign Up Form) */}
      <AuthFormPanel>
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.8, ease: "easeOut" }}
          className="w-full max-w-xl space-y-6 sm:space-y-8"
        >
          {/* Maintenance Notice / Restriction Banners */}
          <MaintenanceNoticeBanners maintenance={maintenance} />

          {/* Header */}
          <div className="space-y-1">
            <h1 className="text-3xl font-medium tracking-tight text-white">
              {showOtpInput ? "Verify Your Email" : "Create New Profile"}
            </h1>
            <p className="text-white/40 text-sm">
              {showOtpInput
                ? `Enter the 6-digit verification code sent to ${EMAILID}`
                : "Input your gym credentials to launch your account."}
            </p>
          </div>

          {showOtpInput ? (
            <form onSubmit={handleVerifySignup} className="space-y-4">
              <div className="space-y-1.5 w-full">
                <label className="text-sm font-medium text-white block">
                  Verification Code (OTP)
                </label>
                <input
                  type="text"
                  placeholder="123456"
                  value={otp}
                  onChange={(e) => setOtp(e.target.value)}
                  required
                  readOnly={isLoading}
                  className="bg-brand-gray border-none rounded-xl h-11 px-4 text-white placeholder:text-white/20 focus:ring-2 focus:ring-white/20 outline-none w-full transition-all font-mono tracking-widest text-lg text-center"
                />
              </div>

              <button
                type="submit"
                disabled={isLoading}
                className="w-full h-14 bg-white text-black font-semibold rounded-xl hover:bg-white/90 active:scale-[0.98] mt-4 flex items-center justify-center transition-all cursor-pointer disabled:opacity-50"
              >
                {isLoading ? "Verifying..." : "Verify & Register"}
              </button>

              <button
                type="button"
                onClick={() => setShowOtpInput(false)}
                className="w-full text-center text-sm text-white/50 hover:text-white pt-2 cursor-pointer transition-colors"
              >
                ← Back to edit details
              </button>
            </form>
          ) : (
            <form onSubmit={handleRequestSignupOtp} className="space-y-3.5">
              {/* Gym Name */}
              <div className="space-y-1.5 w-full">
                <label className="text-sm font-medium text-white block">
                  Gym Name
                </label>
                <input
                  type="text"
                  required
                  readOnly={isLoading}
                  placeholder="The Iron Temple"
                  value={GYMNAME}
                  onChange={(e) => setGYMNAME(e.target.value)}
                  className="bg-brand-gray border-none rounded-xl h-11 px-4 text-white placeholder:text-white/20 focus:ring-2 focus:ring-white/20 outline-none w-full transition-all"
                />
              </div>

              {/* Email Address & Admin Username in 2 columns */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div className="space-y-1.5 w-full">
                  <label className="text-sm font-medium text-white block">
                    Email Address
                  </label>
                  <input
                    type="email"
                    required
                    readOnly={isLoading}
                    placeholder="contact@gym.com"
                    value={EMAILID}
                    onChange={(e) => setEMAILID(e.target.value)}
                    className="bg-brand-gray border-none rounded-xl h-11 px-4 text-white placeholder:text-white/20 focus:ring-2 focus:ring-white/20 outline-none w-full transition-all"
                  />
                </div>

                <div className="space-y-1.5 w-full">
                  <label className="text-sm font-medium text-white block">
                    Admin Username
                  </label>
                  <input
                    type="text"
                    required
                    readOnly={isLoading}
                    placeholder="admin_iron"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    className="bg-brand-gray border-none rounded-xl h-11 px-4 text-white placeholder:text-white/20 focus:ring-2 focus:ring-white/20 outline-none w-full transition-all"
                  />
                  {usernameHasInvalidChars && (
                    <p className="text-xs text-rose-400 pt-0.5">
                      Username cannot contain &apos;@&apos; or spaces.
                    </p>
                  )}
                </div>
              </div>

              {/* Password (full width) */}
              <div className="space-y-1.5 w-full">
                <label className="text-sm font-medium text-white block">
                  Password
                </label>
                <div className="relative">
                  <input
                    type={showPassword ? "text" : "password"}
                    required
                    readOnly={isLoading}
                    placeholder="••••••••"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className="bg-brand-gray border-none rounded-xl h-11 px-4 pr-11 text-white placeholder:text-white/20 focus:ring-2 focus:ring-white/20 outline-none w-full transition-all"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute right-3.5 top-1/2 -translate-y-1/2 text-white/40 hover:text-white transition-colors cursor-pointer"
                    aria-label={showPassword ? "Hide password" : "Show password"}
                  >
                    {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                  </button>
                </div>
                <p className="text-xs text-white/40 pt-0.5">
                  Requires at least 8 symbols, 1 uppercase letter, and 1 digit.
                </p>
              </div>

              {/* Submit Button */}
              <button
                type="submit"
                disabled={isLoading}
                className="w-full h-14 bg-white text-black font-semibold rounded-xl hover:bg-white/90 active:scale-[0.98] mt-3 flex items-center justify-center transition-all cursor-pointer disabled:opacity-50"
              >
                {isLoading ? "Processing..." : "Start Free Trial"}
              </button>
            </form>
          )}

          {/* Footer Link */}
          <div className="text-center text-sm text-white/60">
            <span>Member of the team? </span>
            <Link href="/login" className="text-white font-medium hover:underline">
              Log in
            </Link>
          </div>
        </motion.div>
      </AuthFormPanel>
    </main>
  );
}

/* ==========================================================================
   EZTRACK Login Form
   ========================================================================== */

export function Loginform() {
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const maintenance = usePublicMaintenance();
  const router = useRouter();
  const { showToast } = useToast();

  useEffect(() => {
    const checkSession = async () => {
      const token = localStorage.getItem("eztracker_jwt_access_control_token");
      if (token) {
        router.push(getSessionRole() === "superadmin" ? "/superadmin" : "/webapp");
        return;
      }
      try {
        const refreshed = await attemptRefresh();
        if (refreshed) {
          router.push(getSessionRole() === "superadmin" ? "/superadmin" : "/webapp");
        }
      } catch (err) {
        console.error("Silent login check failed:", err);
      }
    };
    checkSession();
  }, [router]);

  async function handleLogin(e) {
    e.preventDefault();
    setIsLoading(true);
    try {
      const response = await api.post("/api/auth/login", {
        identifier,
        password,
        client: "web",
      });

      showToast(response.data.message || "Logged in successfully", "success");

      if (response.status === 200) {
        // Clear old session cache and user data before saving new tokens.
        clearClientSession();
        storeAuthTokens(response.data);
        if (!localStorage.getItem("eztracker_jwt_access_control_token")) {
          localStorage.setItem("eztracker_jwt_access_control_token", "1");
        }
        router.push(response.data?.role === "SUPERADMIN" ? "/superadmin" : "/webapp");
      }
    } catch (err) {
      console.error("Login error:", err);
      showToast(getErrorMessage(err, "Login failed. Check your credentials."), "error");
    } finally {
      setIsLoading(false);
    }
  }

  return (
    <main className="flex min-h-screen w-full bg-black selection:bg-white/30 p-2 transition-all duration-500 lg:h-screen lg:overflow-hidden lg:p-4 font-sans text-white antialiased">
      {/* Left Column (Hero & Background Image) */}
      <AuthHeroColumn
        title="Welcome Back"
        subtitle="Sign in to access your gym dashboard and live telemetry."
        step={1}
      />

      {/* Right Column (Sign In Form) */}
      <AuthFormPanel>
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.8, ease: "easeOut" }}
          className="w-full max-w-xl space-y-8 lg:space-y-6 sm:space-y-10"
        >
          {/* Maintenance Notice / Restriction Banners */}
          <MaintenanceNoticeBanners maintenance={maintenance} />

          {/* Header */}
          <div className="space-y-1">
            <h1 className="text-3xl font-medium tracking-tight text-white">
              Sign In
            </h1>
            <p className="text-white/40 text-sm">
              Input your credentials to access your gym dashboard.
            </p>
          </div>

          <form onSubmit={handleLogin} className="space-y-4">
            <InputGroup
              label="Username or Email"
              placeholder="admin or you@example.com"
              type="text"
              value={identifier}
              onChange={(e) => setIdentifier(e.target.value)}
              required
            />

            <div className="space-y-1.5">
              <div className="flex justify-between items-center">
                <label className="text-sm font-medium text-white block">
                  Password
                </label>
                <Link
                  href="/forgotpassword"
                  className="text-xs text-white/50 hover:text-white transition-colors"
                >
                  Forgot password?
                </Link>
              </div>
              <div className="relative">
                <input
                  type={showPassword ? "text" : "password"}
                  placeholder="••••••••"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  className="bg-brand-gray border-none rounded-xl h-11 px-4 pr-11 text-white placeholder:text-white/20 focus:ring-2 focus:ring-white/20 outline-none w-full transition-all"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute right-3.5 top-1/2 -translate-y-1/2 text-white/40 hover:text-white transition-colors cursor-pointer"
                  aria-label={showPassword ? "Hide password" : "Show password"}
                >
                  {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                </button>
              </div>
            </div>

            <button
              type="submit"
              disabled={isLoading}
              className="w-full h-14 bg-white text-black font-semibold rounded-xl hover:bg-white/90 active:scale-[0.98] mt-4 flex items-center justify-center transition-all cursor-pointer disabled:opacity-50"
            >
              {isLoading ? "Signing In..." : "Sign In"}
            </button>
          </form>

          {/* Footer Link */}
          <div className="text-center text-sm text-white/60">
            <span>New to EZTRACK? </span>
            <Link href="/Signup" className="text-white font-medium hover:underline">
              Create Account
            </Link>
          </div>
        </motion.div>
      </AuthFormPanel>
    </main>
  );
}

/* ==========================================================================
   EZTRACK Forgot Password Form
   ========================================================================== */

export function ForgotPassword() {
  const [identifier, setIdentifier] = useState("");
  const [otp, setOtp] = useState("");
  const [otpToken, setOtpToken] = useState("");
  const [resetToken, setResetToken] = useState("");
  const [showOtpInput, setShowOtpInput] = useState(false);
  const [showPasswordInputs, setShowPasswordInputs] = useState(false);
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const maintenance = usePublicMaintenance();
  const router = useRouter();
  const { showToast } = useToast();

  useEffect(() => {
    const token = localStorage.getItem("eztracker_jwt_access_control_token");
    if (token) {
      router.push(getSessionRole() === "superadmin" ? "/superadmin" : "/webapp");
    }
  }, [router]);

  const handleRequestOtp = async (e) => {
    e.preventDefault();
    setIsLoading(true);
    try {
      const response = await api.post("/api/auth/request_otp", { identifier });
      showToast(response.data.message || "OTP sent to email.", "success");
      setOtpToken(response.data.otp_token);
      setShowOtpInput(true);
    } catch (err) {
      console.error(err);
      showToast(getErrorMessage(err, "Error requesting OTP."), "error");
    } finally {
      setIsLoading(false);
    }
  };

  const handleVerifyOtp = async (e) => {
    e.preventDefault();
    setIsLoading(true);
    try {
      const response = await api.post("/api/auth/verify_otp", {
        identifier,
        otp,
        otp_token: otpToken,
      });
      showToast(response.data.message || "OTP verified successfully.", "success");
      setResetToken(response.data.reset_token);
      setShowPasswordInputs(true);
      setShowOtpInput(false);
    } catch (err) {
      console.error(err);
      showToast(getErrorMessage(err, "Error verifying OTP."), "error");
    } finally {
      setIsLoading(false);
    }
  };

  const handleResetPassword = async (e) => {
    e.preventDefault();
    if (password !== confirmPassword) {
      showToast("Passwords do not match.", "error");
      return;
    }
    const passwordError = checkPasswordStrength(password);
    if (passwordError) {
      showToast(passwordError, "error");
      return;
    }
    setIsLoading(true);
    try {
      const response = await api.post("/api/auth/reset_password", {
        identifier,
        password,
        reset_token: resetToken,
      });
      showToast(response.data.message || "Password updated successfully.", "success");
      router.push("/login");
    } catch (err) {
      console.error(err);
      showToast(getErrorMessage(err, "Error updating password."), "error");
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <main className="flex min-h-screen w-full bg-black selection:bg-white/30 p-2 transition-all duration-500 lg:h-screen lg:overflow-hidden lg:p-4 font-sans text-white antialiased">
      {/* Left Column (Hero & Background Image) */}
      <AuthHeroColumn
        title="Account Recovery"
        subtitle="Follow the steps to securely restore access to your gym account."
        step={showPasswordInputs ? 3 : showOtpInput ? 2 : 1}
      />

      {/* Right Column */}
      <AuthFormPanel>
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.8, ease: "easeOut" }}
          className="w-full max-w-xl space-y-8 lg:space-y-6 sm:space-y-10"
        >
          {/* Maintenance Notice / Restriction Banners */}
          <MaintenanceNoticeBanners maintenance={maintenance} />

          {/* Header */}
          <div className="space-y-1">
            <h1 className="text-3xl font-medium tracking-tight text-white">
              Reset Password
            </h1>
            <p className="text-white/40 text-sm">
              {showPasswordInputs
                ? "Enter your new password below."
                : showOtpInput
                ? `Enter the 6-digit verification code sent for ${identifier}`
                : "Enter your registered username or email to receive a reset code."}
            </p>
          </div>

          {showPasswordInputs ? (
            <form onSubmit={handleResetPassword} className="space-y-4">
              <div className="space-y-1.5">
                <label className="text-sm font-medium text-white block">
                  New Password
                </label>
                <div className="relative">
                  <input
                    type={showPassword ? "text" : "password"}
                    placeholder="••••••••"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                    className="bg-brand-gray border-none rounded-xl h-11 px-4 pr-11 text-white placeholder:text-white/20 focus:ring-2 focus:ring-white/20 outline-none w-full transition-all"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute right-3.5 top-1/2 -translate-y-1/2 text-white/40 hover:text-white transition-colors cursor-pointer"
                  >
                    {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                  </button>
                </div>
                <p className="text-xs text-white/40 pt-0.5">
                  Requires at least 8 symbols.
                </p>
              </div>

              <InputGroup
                label="Confirm New Password"
                placeholder="••••••••"
                type="password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                required
              />

              <button
                type="submit"
                disabled={isLoading}
                className="w-full h-14 bg-white text-black font-semibold rounded-xl hover:bg-white/90 active:scale-[0.98] mt-4 flex items-center justify-center transition-all cursor-pointer disabled:opacity-50"
              >
                {isLoading ? "Updating..." : "Update Password"}
              </button>
            </form>
          ) : showOtpInput ? (
            <form onSubmit={handleVerifyOtp} className="space-y-4">
              <InputGroup
                label="Verification Code (OTP)"
                placeholder="123456"
                type="text"
                value={otp}
                onChange={(e) => setOtp(e.target.value)}
                required
              />

              <button
                type="submit"
                disabled={isLoading}
                className="w-full h-14 bg-white text-black font-semibold rounded-xl hover:bg-white/90 active:scale-[0.98] mt-4 flex items-center justify-center transition-all cursor-pointer disabled:opacity-50"
              >
                {isLoading ? "Verifying..." : "Verify Code"}
              </button>

              <button
                type="button"
                onClick={() => setShowOtpInput(false)}
                className="w-full text-center text-sm text-white/50 hover:text-white pt-2 cursor-pointer transition-colors"
              >
                ← Back to username or email
              </button>
            </form>
          ) : (
            <form onSubmit={handleRequestOtp} className="space-y-4">
              <InputGroup
                label="Username or Email"
                placeholder="username or owner@example.com"
                type="text"
                value={identifier}
                onChange={(e) => setIdentifier(e.target.value)}
                required
              />

              <button
                type="submit"
                disabled={isLoading}
                className="w-full h-14 bg-white text-black font-semibold rounded-xl hover:bg-white/90 active:scale-[0.98] mt-4 flex items-center justify-center transition-all cursor-pointer disabled:opacity-50"
              >
                {isLoading ? "Sending Code..." : "Send Verification Code"}
              </button>
            </form>
          )}

          {/* Footer Link */}
          <div className="text-center text-sm text-white/60">
            <span>Remembered credentials? </span>
            <Link href="/login" className="text-white font-medium hover:underline">
              Log in
            </Link>
          </div>
        </motion.div>
      </AuthFormPanel>
    </main>
  );
}

// Default export alias to App as requested
export default function App() {
  return <Signupform />;
}