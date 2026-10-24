"use client";
import React, { useState, useEffect, useRef } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import axios from "axios";
import { motion } from "motion/react";
import { 
  Eye, 
  EyeOff, 
  ArrowLeft,
  KeyRound,
  Check
} from "lucide-react";
import { useToast } from "@/context/ToastContext";
import { attemptRefresh, storeCsrfToken } from "@/lib/api";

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

function gymNameToSlug(name) {
  return (name || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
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

/* ==========================================================================
   EZTRACK Sign Up Form
   ========================================================================== */

export function Signupform() {
  const [GYMNAME, setGYMNAME] = useState("");
  const [EMAILID, setEMAILID] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [slug, setSlug] = useState("");
  const [slugStatus, setSlugStatus] = useState(null); // null | 'checking' | 'available' | 'taken' | 'invalid'
  const [otp, setOtp] = useState("");
  const [otpToken, setOtpToken] = useState("");
  const [showOtpInput, setShowOtpInput] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const router = useRouter();
  const { showToast } = useToast();
  const slugCheckTimer = useRef(null);

  // Auto-generate slug from gym name
  function gymNameToSlug(name) {
    return (name || "")
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48);
  }

  function handleGymNameChange(value) {
    setGYMNAME(value);
    const generated = gymNameToSlug(value);
    setSlug(generated);
    debouncedCheckSlug(generated);
  }

  function handleSlugChange(value) {
    // Only allow valid slug chars while typing
    const sanitized = value.toLowerCase().replace(/[^a-z0-9-]/g, '');
    setSlug(sanitized);
    debouncedCheckSlug(sanitized);
  }

  function debouncedCheckSlug(value) {
    if (!value || value.length < 3) {
      setSlugStatus(value ? 'invalid' : null);
      return;
    }
    setSlugStatus('checking');
    clearTimeout(slugCheckTimer.current);
    slugCheckTimer.current = setTimeout(() => checkSlugAvailability(value), 500);
  }

  async function checkSlugAvailability(value) {
    if (!value || value.length < 3) {
      setSlugStatus('invalid');
      return;
    }
    try {
      const res = await api.get(`/api/auth/check-slug/${value}`);
      setSlugStatus(res.data.available ? 'available' : 'taken');
    } catch {
      setSlugStatus(null);
    }
  }

  useEffect(() => {
    const token = localStorage.getItem("eztracker_jwt_access_control_token");
    if (token) {
      router.push("/webapp");
    }
  }, [router]);

  async function handleRequestSignupOtp(event) {
    event.preventDefault();
    const passwordError = checkPasswordStrength(password);
    if (passwordError) {
      showToast(passwordError, "error");
      return;
    }
    if (slugStatus !== 'available') {
      showToast("Please choose a valid and available gym slug.", "error");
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
    const passwordError = checkPasswordStrength(password);
    if (passwordError) {
      showToast(passwordError, "error");
      return;
    }
    if (slugStatus !== 'available') {
      showToast("Please choose a valid and available gym slug.", "error");
      return;
    }
    setIsLoading(true);
    try {
      const response = await api.post(
        "/api/auth/signup",
        { username, password, GYMNAME, EMAILID, slug, otp: otp || "000000", otp_token: otpToken || "dummy" }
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
      <div className="flex-1 flex flex-col items-center justify-center py-12 lg:py-6 px-4 sm:px-12 lg:px-16 xl:px-24 overflow-y-auto lg:overflow-hidden">
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.8, ease: "easeOut" }}
          className="w-full max-w-xl space-y-6 sm:space-y-8"
        >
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
              {/* Gym Name & Gym Slug in 2 columns */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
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
                    onChange={(e) => handleGymNameChange(e.target.value)}
                    className="bg-brand-gray border-none rounded-xl h-11 px-4 text-white placeholder:text-white/20 focus:ring-2 focus:ring-white/20 outline-none w-full transition-all"
                  />
                </div>

                <div className="space-y-1.5 w-full">
                  <div className="flex justify-between items-center">
                    <label className="text-sm font-medium text-white block">
                      Gym Slug <span className="text-white/40 text-xs font-normal">(Staff ID)</span>
                    </label>
                    {slugStatus === 'checking' && <span className="text-xs text-white/40 animate-pulse font-mono">Checking...</span>}
                    {slugStatus === 'available' && <span className="text-xs text-emerald-400 font-mono">Available ✓</span>}
                    {slugStatus === 'taken' && <span className="text-xs text-rose-400 font-mono">Taken ✗</span>}
                    {slugStatus === 'invalid' && <span className="text-xs text-amber-400 font-mono">Too short</span>}
                  </div>
                  <input
                    type="text"
                    required
                    readOnly={isLoading}
                    placeholder="iron-temple"
                    value={slug}
                    onChange={(e) => handleSlugChange(e.target.value)}
                    className={`bg-brand-gray border rounded-xl h-11 px-4 text-white placeholder:text-white/20 focus:ring-2 outline-none w-full transition-all font-mono text-sm ${
                      slugStatus === 'available' 
                        ? 'border-emerald-500/50 focus:ring-emerald-500/30' 
                        : slugStatus === 'taken' 
                        ? 'border-rose-500/50 focus:ring-rose-500/30' 
                        : 'border-transparent focus:ring-white/20'
                    }`}
                  />
                </div>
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
      </div>
    </main>
  );
}

/* ==========================================================================
   EZTRACK Login Form
   ========================================================================== */

export function Loginform() {
  const [loginMode, setLoginMode] = useState("owner"); // 'owner' | 'staff'
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [gymSlug, setGymSlug] = useState("");
  const [gymName, setGymName] = useState("");
  const [slugLookupState, setSlugLookupState] = useState(null);
  const [showPassword, setShowPassword] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const router = useRouter();
  const { showToast } = useToast();

  useEffect(() => {
    const checkSession = async () => {
      const token = localStorage.getItem("eztracker_jwt_access_control_token");
      if (token) {
        router.push("/webapp");
        return;
      }
      try {
        const refreshed = await attemptRefresh();
        if (refreshed) {
          router.push("/webapp");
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
      let response;
      if (loginMode === "owner") {
        response = await api.post("/api/auth/login", { username, password });
      } else {
        if (!gymSlug.trim()) {
          showToast("Please enter your Gym Slug.", "error");
          setIsLoading(false);
          return;
        }
        if (slugLookupState === "not_found") {
          showToast("No gym found with that slug.", "error");
          setIsLoading(false);
          return;
        }
        response = await api.post("/api/auth/staff-login", {
          gym_slug: gymSlug.trim(),
          username,
          password,
        });
      }

      showToast(response.data.message || "Logged in successfully", "success");

      if (response.status === 200) {
        if (response.data.csrf_token) {
          storeCsrfToken(response.data.csrf_token);
        }

        const { access_token, refresh_token } = response.data;
        if (access_token) localStorage.setItem("ezt_access_token", access_token);
        if (refresh_token) localStorage.setItem("ezt_refresh_token", refresh_token);

        try {
          const payload = JSON.parse(atob(access_token.split(".")[1]));
          localStorage.setItem("eztracker_jwt_access_control_token", String((payload.exp || 0) * 1000));
        } catch {
          localStorage.setItem("eztracker_jwt_access_control_token", "1");
        }
        router.push("/webapp");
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
      <div className="flex-1 flex flex-col items-center justify-center py-12 lg:py-6 px-4 sm:px-12 lg:px-16 xl:px-24 overflow-y-auto lg:overflow-hidden">
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.8, ease: "easeOut" }}
          className="w-full max-w-xl space-y-8 lg:space-y-6 sm:space-y-10"
        >
          {/* Header */}
          <div className="space-y-1">
            <h1 className="text-3xl font-medium tracking-tight text-white">
              Sign In
            </h1>
            <p className="text-white/40 text-sm">
              Input your credentials to access your gym dashboard.
            </p>
          </div>

          {/* Role Toggle: Owner vs Staff */}
          <div className="flex rounded-xl bg-brand-gray p-1 border border-white/5">
            <button
              type="button"
              onClick={() => {
                setLoginMode("owner");
                setUsername("");
                setPassword("");
                setGymSlug("");
                setGymName("");
                setSlugLookupState(null);
              }}
              className={`flex-1 py-2.5 rounded-lg text-xs sm:text-sm font-medium transition-all cursor-pointer ${
                loginMode === "owner"
                  ? "bg-white text-black shadow-sm font-semibold"
                  : "text-white/60 hover:text-white"
              }`}
            >
              Gym Owner
            </button>
            <button
              type="button"
              onClick={() => {
                setLoginMode("staff");
                setUsername("");
                setPassword("");
                setGymSlug("");
                setGymName("");
                setSlugLookupState(null);
              }}
              className={`flex-1 py-2.5 rounded-lg text-xs sm:text-sm font-medium transition-all cursor-pointer ${
                loginMode === "staff"
                  ? "bg-white text-black shadow-sm font-semibold"
                  : "text-white/60 hover:text-white"
              }`}
            >
              Staff Member
            </button>
          </div>

          <form onSubmit={handleLogin} className="space-y-4">
            {loginMode === "staff" && (
              <div className="space-y-1.5 w-full">
                <div className="flex justify-between items-center">
                  <label className="text-sm font-medium text-white block">
                    Gym Slug
                  </label>
                  {slugLookupState === "found" && (
                    <span className="text-xs text-emerald-400 font-mono">{gymName} ✓</span>
                  )}
                  {slugLookupState === "not_found" && (
                    <span className="text-xs text-rose-400 font-mono">Gym not found</span>
                  )}
                </div>
                <input
                  type="text"
                  placeholder="iron-gym"
                  value={gymSlug}
                  onChange={(e) => setGymSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ""))}
                  onBlur={async () => {
                    if (!gymSlug.trim()) return;
                    try {
                      const res = await api.get(`/api/auth/gym-by-slug/${gymSlug.trim()}`);
                      setGymName(res.data.gymName);
                      setSlugLookupState("found");
                    } catch {
                      setGymName("");
                      setSlugLookupState("not_found");
                    }
                  }}
                  className="bg-brand-gray border-none rounded-xl h-11 px-4 text-white placeholder:text-white/20 focus:ring-2 focus:ring-white/20 outline-none w-full transition-all font-mono text-sm"
                  required
                />
                {slugLookupState === "found" && (
                  <p className="text-xs text-emerald-400 font-medium">Logging in to: <strong>{gymName}</strong></p>
                )}
                {slugLookupState === "not_found" && (
                  <p className="text-xs text-rose-400">No gym found with this slug. Check with your admin.</p>
                )}
                {!slugLookupState && (
                  <p className="text-[11px] text-white/40">Your gym&apos;s short login name. Ask your admin if unsure.</p>
                )}
              </div>
            )}

            <InputGroup
              label="Username or Email"
              placeholder={loginMode === "owner" ? "admin" : "staff_username"}
              type="text"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              required
            />

            <div className="space-y-1.5">
              <div className="flex justify-between items-center">
                <label className="text-sm font-medium text-white block">
                  Password
                </label>
                {loginMode === "owner" && (
                  <Link
                    href="/forgotpassword"
                    className="text-xs text-white/50 hover:text-white transition-colors"
                  >
                    Forgot password?
                  </Link>
                )}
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
              {isLoading ? "Signing In..." : loginMode === "staff" ? "Sign In as Staff" : "Sign In"}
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
      </div>
    </main>
  );
}

/* ==========================================================================
   EZTRACK Forgot Password Form
   ========================================================================== */

export function ForgotPassword() {
  const [email, setEmail] = useState("");
  const [otp, setOtp] = useState("");
  const [otpToken, setOtpToken] = useState("");
  const [resetToken, setResetToken] = useState("");
  const [showOtpInput, setShowOtpInput] = useState(false);
  const [showPasswordInputs, setShowPasswordInputs] = useState(false);
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const router = useRouter();
  const { showToast } = useToast();

  useEffect(() => {
    const token = localStorage.getItem("eztracker_jwt_access_control_token");
    if (token) {
      router.push("/webapp");
    }
  }, [router]);

  const handleRequestOtp = async (e) => {
    e.preventDefault();
    setIsLoading(true);
    try {
      const response = await api.post("/api/auth/request_otp", { email });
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
        email,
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
        email,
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
      <div className="flex-1 flex flex-col items-center justify-center py-12 lg:py-6 px-4 sm:px-12 lg:px-16 xl:px-24 overflow-y-auto lg:overflow-hidden">
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.8, ease: "easeOut" }}
          className="w-full max-w-xl space-y-8 lg:space-y-6 sm:space-y-10"
        >
          {/* Header */}
          <div className="space-y-1">
            <h1 className="text-3xl font-medium tracking-tight text-white">
              Reset Password
            </h1>
            <p className="text-white/40 text-sm">
              {showPasswordInputs
                ? "Enter your new password below."
                : showOtpInput
                ? `Enter the 6-digit verification code sent to ${email}`
                : "Enter your registered email to receive a reset code."}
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
                ← Back to email input
              </button>
            </form>
          ) : (
            <form onSubmit={handleRequestOtp} className="space-y-4">
              <InputGroup
                label="Gym Administrator Email"
                placeholder="owner@example.com"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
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
      </div>
    </main>
  );
}

// Default export alias to App as requested
export default function App() {
  return <Signupform />;
}