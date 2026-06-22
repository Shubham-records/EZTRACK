"use client";
import React, { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import Image from "next/image";
import img from "@/assets/img.png";
import axios from "axios";
import { useToast } from "@/context/ToastContext";
import { attemptRefresh, storeCsrfToken } from "@/lib/api";

const api = axios.create({
  baseURL: process.env.NEXT_PUBLIC_API_URL,
  withCredentials: true, // AUDIT-FIX (P1-4): Accept HttpOnly cookie for refresh token
});

function getErrorMessage(err, fallback = "An error occurred.") {
  if (err.response && err.response.data && err.response.data.detail) {
    const detail = err.response.data.detail;
    if (typeof detail === "string") {
      return detail;
    }
    if (Array.isArray(detail)) {
      return detail.map(d => d.msg || JSON.stringify(d)).join(", ");
    }
    if (typeof detail === "object") {
      return JSON.stringify(detail);
    }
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

export function Signupform() {
  const [GYMNAME, setGYMNAME] = useState("");
  const [EMAILID, setEMAILID] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [slug, setSlug] = useState("");
  const [slugStatus, setSlugStatus] = useState(null); // null | 'checking' | 'available' | 'taken' | 'invalid'
  const [otp, setOtp] = useState("");
  const [otpToken, setOtpToken] = useState("");
  const [showOtpInput, setShowOtpInput] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const router = useRouter();
  const { showToast } = useToast();
  const slugCheckTimer = React.useRef(null);

  // Auto-generate slug from gym name
  function gymNameToSlug(name) {
    return name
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

  React.useEffect(() => {
    const token = localStorage.getItem('eztracker_jwt_access_control_token');
    if (token) {
      router.push("/webapp");
    }
  }, [router]);

  async function handleRequestSignupOtp(event) {
    event.preventDefault();
    const passwordError = checkPasswordStrength(password);
    if (passwordError) {
      showToast(passwordError, 'error');
      return;
    }
    setIsLoading(true);
    try {
      const response = await api.post("/api/auth/request_signup_otp", {
        email: EMAILID,
      });
      showToast(response.data.message, 'success');
      setOtpToken(response.data.otp_token);
      setShowOtpInput(true);
    } catch (err) {
      console.error(err);
      showToast(getErrorMessage(err, "Failed to send OTP."), 'error');
    } finally {
      setIsLoading(false);
    }
  }

  async function handleVerifySignup(event) {
    event.preventDefault();
    const passwordError = checkPasswordStrength(password);
    if (passwordError) {
      showToast(passwordError, 'error');
      return;
    }
    if (slugStatus !== 'available') {
      showToast("Please choose a valid and available gym slug.", 'error');
      return;
    }
    setIsLoading(true);
    try {
      const response = await api.post(
        "/api/auth/signup",
        { username, password, GYMNAME, EMAILID, slug, otp: otp || "000000", otp_token: otpToken || "dummy" }
      );

      showToast(response.data, 'success');
      router.push("/login");
    } catch (err) {
      console.error(err);
      showToast(getErrorMessage(err, "Signup failed."), 'error');
    } finally {
      setIsLoading(false);
    }
  }

  return (
    <section className="flex min-h-screen bg-background-light dark:bg-background-dark font-body">
      <div className="hidden lg:flex flex-1 flex-col justify-center items-center relative overflow-hidden bg-gradient-to-br from-primary to-teal-800 p-8">
        <div className="absolute top-[-10%] right-[-10%] w-[40%] h-[40%] bg-white/10 rounded-full blur-3xl"></div>
        <div className="absolute bottom-[-10%] left-[-10%] w-[30%] h-[30%] bg-white/15 rounded-full blur-2xl"></div>

        <h1 className="text-6xl font-extrabold text-white text-center mb-8 tracking-tight drop-shadow-md z-10">
          Elevate Your Gym
        </h1>
        <div className="w-full max-w-md relative z-10 drop-shadow-2xl">
          <Image src={img} alt="Illustration" layout="responsive" />
        </div>
      </div>

      <div className="flex-1 flex flex-col justify-center items-center p-8 bg-surface-light dark:bg-surface-dark">
        <div className="w-full max-w-md">
          <Link href="/" className="text-zinc-500 hover:text-primary transition-colors mb-8 flex items-center gap-2 font-medium">
            <svg width="20" height="20" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M10 19l-7-7m0 0l7-7m-7 7h18"></path></svg>
            Back to Home
          </Link>

          <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-8 shadow-soft">
            <h2 className="text-3xl font-bold text-zinc-900 dark:text-white mb-2">Create Account</h2>
            <p className="text-zinc-500 dark:text-zinc-400 mb-8">Join the EZTRACK community today</p>

            {showOtpInput ? (
              <form onSubmit={handleVerifySignup} className="flex flex-col gap-5">
                <div className="space-y-1">
                  <label className="text-xs font-bold text-zinc-500 uppercase tracking-wider">ENTER OTP (emailed to you)</label>
                  <input
                    type="text"
                    required
                    readOnly={isLoading}
                    placeholder="123456"
                    value={otp}
                    onChange={(event) => setOtp(event.target.value)}
                    className="w-full px-4 py-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary focus:border-transparent transition-all"
                  />
                </div>
                <button 
                  type="submit" 
                  disabled={isLoading}
                  className="w-full py-3.5 rounded-lg border-none bg-gradient-to-r from-primary to-teal-700 text-white font-bold text-base cursor-pointer shadow-lg shadow-primary/30 hover:shadow-primary/50 transform hover:-translate-y-0.5 transition-all mt-4 disabled:opacity-50"
                >
                  {isLoading ? "Verifying..." : "Verify & Register"}
                </button>
              </form>
            ) : (
              <form onSubmit={handleRequestSignupOtp} className="flex flex-col gap-5">
                <div className="space-y-1">
                  <label className="text-xs font-bold text-zinc-500 uppercase tracking-wider">GYM NAME</label>
                  <input
                    type="text"
                    required
                    readOnly={isLoading}
                    placeholder="The Iron Temple"
                    value={GYMNAME}
                    onChange={(event) => handleGymNameChange(event.target.value)}
                    className="w-full px-4 py-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary focus:border-transparent transition-all"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-bold text-zinc-500 uppercase tracking-wider">GYM SLUG <span className="normal-case font-normal">(staff login ID)</span></label>
                  <div className="relative">
                    <input
                      type="text"
                      required
                      readOnly={isLoading}
                      placeholder="iron-temple"
                      value={slug}
                      onChange={(event) => handleSlugChange(event.target.value)}
                      className={`w-full px-4 py-3 pr-10 rounded-lg border bg-zinc-50 dark:bg-zinc-800 text-zinc-900 dark:text-white outline-none focus:ring-2 focus:border-transparent transition-all ${slugStatus === 'available' ? 'border-green-400 focus:ring-green-400' : slugStatus === 'taken' ? 'border-red-400 focus:ring-red-400' : 'border-zinc-300 dark:border-zinc-700 focus:ring-primary'}`}
                    />
                    <span className="absolute right-3 top-1/2 -translate-y-1/2 text-sm">
                      {slugStatus === 'checking' && <span className="text-zinc-400 animate-pulse">Checking...</span>}
                      {slugStatus === 'available' && <span className="text-green-500 font-semibold">Available ✓</span>}
                      {slugStatus === 'taken' && <span className="text-red-500 font-semibold">Taken ✗</span>}
                      {slugStatus === 'invalid' && <span className="text-amber-500">Too short</span>}
                    </span>
                  </div>
                  <p className="text-[10px] text-zinc-400 mt-1">Staff will use this to log in. E.g. iron-temple</p>
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-bold text-zinc-500 uppercase tracking-wider">EMAIL ADDRESS</label>
                  <input
                    type="email"
                    required
                    readOnly={isLoading}
                    placeholder="contact@gym.com"
                    value={EMAILID}
                    onChange={(event) => setEMAILID(event.target.value)}
                    className="w-full px-4 py-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary focus:border-transparent transition-all"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-bold text-zinc-500 uppercase tracking-wider">USERNAME</label>
                  <input
                    type="text"
                    required
                    readOnly={isLoading}
                    placeholder="admin_iron"
                    value={username}
                    onChange={(event) => setUsername(event.target.value)}
                    className="w-full px-4 py-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary focus:border-transparent transition-all"
                  />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-bold text-zinc-500 uppercase tracking-wider">PASSWORD</label>
                  <input
                    type="password"
                    required
                    readOnly={isLoading}
                    placeholder="••••••••"
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    className="w-full px-4 py-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary focus:border-transparent transition-all"
                  />
                  <p className="text-[10px] text-zinc-400 mt-1">
                    Password must be at least 8 characters long, containing at least one uppercase letter and one digit.
                  </p>
                </div>

                <button 
                  type="submit" 
                  disabled={isLoading}
                  className="w-full py-3.5 rounded-lg border-none bg-gradient-to-r from-primary to-teal-700 text-white font-bold text-base cursor-pointer shadow-lg shadow-primary/30 hover:shadow-primary/50 transform hover:-translate-y-0.5 transition-all mt-4 disabled:opacity-50"
                >
                  {isLoading ? "Processing..." : "Start Free Trial"}
                </button>
              </form>
            )}

            <p className="text-center mt-8 text-zinc-500 text-sm">
              Already registered? {' '}
              <Link href="/login" className="text-primary font-bold hover:underline">
                Sign In
              </Link>
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}

export function Loginform() {
  const [loginMode, setLoginMode] = useState("owner"); // 'owner' | 'staff'
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [gymSlug, setGymSlug] = useState("");
  const [gymName, setGymName] = useState(""); // resolved from slug
  const [slugLookupState, setSlugLookupState] = useState(null); // null | 'found' | 'not_found'
  const [isLoading, setIsLoading] = useState(false);
  const router = useRouter();
  const { showToast } = useToast();

  React.useEffect(() => {
    const checkSession = async () => {
      const token = localStorage.getItem('eztracker_jwt_access_control_token');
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

  async function handlelogin(event) {
    event.preventDefault();
    setIsLoading(true);
    try {
      let response;
      if (loginMode === "owner") {
        response = await api.post("/api/auth/login", { username, password });
      } else {
        if (!gymSlug.trim()) {
          showToast("Please enter your Gym Slug.", 'error');
          setIsLoading(false);
          return;
        }
        if (slugLookupState === 'not_found') {
          showToast("No gym found with that slug. Please check and try again.", 'error');
          setIsLoading(false);
          return;
        }
        response = await api.post("/api/auth/staff-login", {
          gym_slug: gymSlug.trim(),
          username,
          password,
        });
      }

      showToast(response.data.message, 'success');

      if (response.status === 200) {
        // CSRF-FIX: Persist the csrf_token from the login response into sessionStorage
        if (response.data.csrf_token) {
          storeCsrfToken(response.data.csrf_token);
        }
        
        // SEC-01 REVISED: Third-party cookies are blocked by modern browsers cross-origin.
        // We now store the real access and refresh tokens explicitly.
        const { access_token, refresh_token } = response.data;
        if (access_token) localStorage.setItem('ezt_access_token', access_token);
        if (refresh_token) localStorage.setItem('ezt_refresh_token', refresh_token);
        
        try {
          // Keep the existing timestamp expiration tracker
          const payload = JSON.parse(atob(access_token.split('.')[1]));
          localStorage.setItem('eztracker_jwt_access_control_token', String((payload.exp || 0) * 1000));
        } catch {
          localStorage.setItem('eztracker_jwt_access_control_token', '1');
        }
        router.push("/webapp");
      }
    } catch (err) {
      console.error("Login error:", err);
      showToast(getErrorMessage(err, "Login failed."), 'error');
    } finally {
      setIsLoading(false);
    }
  }

  return (
    <section className="flex min-h-screen bg-background-light dark:bg-background-dark font-body">
      <div className="hidden lg:flex flex-1 flex-col justify-center items-center relative overflow-hidden bg-gradient-to-br from-primary to-teal-900 p-8">
        <div className="absolute top-[-10%] right-[-10%] w-[40%] h-[40%] bg-white/5 rounded-full blur-3xl"></div>

        <h1 className="text-6xl font-extrabold text-white text-center mb-8 tracking-tight drop-shadow-md z-10">
          Welcome Back
        </h1>
        <div className="w-full max-w-md relative z-10 drop-shadow-2xl">
          <Image src={img} alt="Illustration" layout="responsive" />
        </div>
      </div>

      <div className="flex-1 flex flex-col justify-center items-center p-8 bg-surface-light dark:bg-surface-dark">
        <div className="w-full max-w-md">
          <Link href="/" className="text-zinc-500 hover:text-primary transition-colors mb-8 flex items-center gap-2 font-medium">
            <svg width="20" height="20" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M10 19l-7-7m0 0l7-7m-7 7h18"></path></svg>
            Back to Home
          </Link>

          <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-8 shadow-soft">
            <h2 className="text-3xl font-bold text-zinc-900 dark:text-white mb-2">Login</h2>
            <p className="text-zinc-500 dark:text-zinc-400 mb-6">Access your gym dashboard</p>

            {/* Mode Toggle */}
            <div className="flex rounded-xl bg-zinc-100 dark:bg-zinc-800 p-1 mb-6">
              <button
                type="button"
                onClick={() => { setLoginMode("owner"); setUsername(""); setPassword(""); setGymSlug(""); setGymName(""); setSlugLookupState(null); }}
                className={`flex-1 py-2 rounded-lg text-sm font-semibold transition-all ${
                  loginMode === "owner"
                    ? "bg-white dark:bg-zinc-700 text-zinc-900 dark:text-white shadow-sm"
                    : "text-zinc-500 dark:text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-300"
                }`}
              >
                Gym Owner
              </button>
              <button
                type="button"
                onClick={() => { setLoginMode("staff"); setUsername(""); setPassword(""); setGymSlug(""); setGymName(""); setSlugLookupState(null); }}
                className={`flex-1 py-2 rounded-lg text-sm font-semibold transition-all ${
                  loginMode === "staff"
                    ? "bg-white dark:bg-zinc-700 text-zinc-900 dark:text-white shadow-sm"
                    : "text-zinc-500 dark:text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-300"
                }`}
              >
                Staff Member
              </button>
            </div>

            <form onSubmit={handlelogin} className="flex flex-col gap-5">
              {loginMode === "staff" && (
                <div className="space-y-1">
                  <label className="text-xs font-bold text-zinc-500 uppercase tracking-wider">Gym Slug</label>
                  <input
                    type="text"
                    required
                    readOnly={isLoading}
                    placeholder="e.g. iron-temple"
                    value={gymSlug}
                    onChange={(event) => setGymSlug(event.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))}
                    onBlur={async () => {
                      if (!gymSlug.trim()) return;
                      try {
                        const res = await api.get(`/api/auth/gym-by-slug/${gymSlug.trim()}`);
                        setGymName(res.data.gymName);
                        setSlugLookupState('found');
                      } catch {
                        setGymName('');
                        setSlugLookupState('not_found');
                      }
                    }}
                    className={`w-full px-4 py-3 rounded-lg border bg-zinc-50 dark:bg-zinc-800 text-zinc-900 dark:text-white outline-none focus:ring-2 focus:border-transparent transition-all text-sm ${slugLookupState === 'found' ? 'border-green-400 focus:ring-green-400' : slugLookupState === 'not_found' ? 'border-red-400 focus:ring-red-400' : 'border-zinc-300 dark:border-zinc-700 focus:ring-primary'}`}
                  />
                  {slugLookupState === 'found' && (
                    <p className="text-xs text-green-600 dark:text-green-400 font-medium mt-1">Logging in to: <strong>{gymName}</strong></p>
                  )}
                  {slugLookupState === 'not_found' && (
                    <p className="text-xs text-red-500 mt-1">No gym found with this slug. Check with your admin.</p>
                  )}
                  {!slugLookupState && (
                    <p className="text-[10px] text-zinc-400">Your gym&apos;s short login name. Ask your admin if unsure.</p>
                  )}
                </div>
              )}
              <div className="space-y-1">
                <label className="text-xs font-bold text-zinc-500 uppercase tracking-wider">USERNAME</label>
                <input
                  type="text"
                  required
                  readOnly={isLoading}
                  placeholder={loginMode === "owner" ? "admin" : "Your staff username"}
                  value={username}
                  onChange={(event) => setUsername(event.target.value)}
                  className="w-full px-4 py-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary focus:border-transparent transition-all"
                />
              </div>
              <div className="space-y-1">
                <div className="flex justify-between items-center">
                  <label className="text-xs font-bold text-zinc-500 uppercase tracking-wider">PASSWORD</label>
                  {loginMode === "owner" && (
                    <Link href="/forgotpassword" className="text-sm text-primary font-bold hover:underline">Forgot password?</Link>
                  )}
                </div>
                <input
                  type="password"
                  required
                  readOnly={isLoading}
                  placeholder="••••••••"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  className="w-full px-4 py-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary focus:border-transparent transition-all"
                />
              </div>

              <button
                type="submit"
                disabled={isLoading}
                className="w-full py-3.5 rounded-lg border-none bg-gradient-to-r from-primary to-teal-700 text-white font-bold text-base cursor-pointer shadow-lg shadow-primary/30 hover:shadow-primary/50 transform hover:-translate-y-0.5 transition-all mt-4 disabled:opacity-50"
              >
                {isLoading ? "Signing In..." : loginMode === "staff" ? "Sign In as Staff" : "Sign In"}
              </button>
            </form>

            <p className="text-center mt-8 text-zinc-500 text-sm">
              New here? {' '}
              <Link href="/Signup" className="text-primary font-bold hover:underline">
                Create account
              </Link>
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}

export function ForgotPassword() {
  const [email, setEmail] = useState("");
  const [otp, setOtp] = useState("");
  const [otpToken, setOtpToken] = useState("");
  const [resetToken, setResetToken] = useState("");
  const [showOtpInput, setShowOtpInput] = useState(false);
  const [showPasswordInputs, setShowPasswordInputs] = useState(false);
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const router = useRouter();
  const { showToast } = useToast();

  React.useEffect(() => {
    const token = localStorage.getItem('eztracker_jwt_access_control_token');
    if (token) {
      router.push("/webapp");
    }
  }, [router]);

  const handleRequestOtp = async (event) => {
    event.preventDefault();
    setIsLoading(true);
    try {
      const response = await api.post("/api/auth/request_otp", { email });
      showToast(response.data.message, 'success');
      setOtpToken(response.data.otp_token);
      setShowOtpInput(true);
    } catch (err) {
      console.error(err);
      showToast(getErrorMessage(err, "Error requesting OTP."), 'error');
    } finally {
      setIsLoading(false);
    }
  };

  const handleVerifyOtp = async (event) => {
    event.preventDefault();
    setIsLoading(true);
    try {
      const response = await api.post("/api/auth/verify_otp", { email, otp, otp_token: otpToken });
      showToast(response.data.message, 'success');
      setResetToken(response.data.reset_token);
      setShowPasswordInputs(true);
      setShowOtpInput(false);
    } catch (err) {
      console.error(err);
      showToast(getErrorMessage(err, "Error verifying OTP."), 'error');
    } finally {
      setIsLoading(false);
    }
  };

  const handleResetPassword = async (event) => {
    event.preventDefault();
    if (password !== confirmPassword) {
      showToast("Passwords do not match. Please try again.", 'error');
      return;
    }
    const passwordError = checkPasswordStrength(password);
    if (passwordError) {
      showToast(passwordError, 'error');
      return;
    }
    setIsLoading(true);
    try {
      const response = await api.post("/api/auth/reset_password", {
        email,
        password,
        reset_token: resetToken
      });
      showToast(response.data.message, 'success');
      router.push("/login");
    } catch (err) {
      console.error(err);
      showToast(getErrorMessage(err, "Error resetting password."), 'error');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <section className="flex min-h-screen bg-background-light dark:bg-background-dark font-body">
      <div className="hidden lg:flex flex-1 flex-col justify-center items-center bg-gradient-to-br from-primary to-teal-900 p-8 text-white">
        <h1 className="text-5xl font-extrabold mb-8 tracking-tight">Forgot Password?</h1>
        <div className="w-full max-w-md">
          <Image src={img} alt="Background" layout="responsive" />
        </div>
      </div>
      <div className="flex-1 flex flex-col justify-center items-center p-8 bg-surface-light dark:bg-surface-dark">
        <div className="w-full max-w-md">
          <Link href="/" className="text-zinc-500 hover:text-primary transition-colors mb-8 flex items-center gap-2 font-medium">
            {"< Back to Home"}
          </Link>

          <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-8 shadow-soft">
            {showOtpInput ? (
              <form autoComplete="off" className="flex flex-col gap-5" onSubmit={handleVerifyOtp}>
                <div className="space-y-1">
                  <label className="text-xs font-bold text-zinc-500 uppercase tracking-wider">Enter OTP</label>
                  <input
                    type="text"
                    value={otp}
                    onChange={(e) => setOtp(e.target.value)}
                    readOnly={isLoading}
                    className="w-full px-4 py-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary transition-all"
                  />
                </div>
                <button 
                  className="w-full py-3.5 rounded-lg border-none bg-primary text-white font-bold cursor-pointer hover:bg-teal-700 transition-all disabled:opacity-50" 
                  type="submit"
                  disabled={isLoading}
                >
                  {isLoading ? "Checking..." : "Check OTP"}
                </button>
              </form>
            ) : showPasswordInputs ? (
              <form autoComplete="off" className="flex flex-col gap-5" onSubmit={handleResetPassword}>
                <div className="space-y-1">
                  <label className="text-xs font-bold text-zinc-500 uppercase tracking-wider">New Password</label>
                  <input
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    readOnly={isLoading}
                    className="w-full px-4 py-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary transition-all"
                  />
                  <p className="text-[10px] text-zinc-400 mt-1">
                    Password must be at least 8 characters long, containing at least one uppercase letter and one digit.
                  </p>
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-bold text-zinc-500 uppercase tracking-wider">Confirm Password</label>
                  <input
                    type="password"
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    readOnly={isLoading}
                    className="w-full px-4 py-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary transition-all"
                  />
                </div>
                <button 
                  className="w-full py-3.5 rounded-lg border-none bg-primary text-white font-bold cursor-pointer hover:bg-teal-700 transition-all disabled:opacity-50" 
                  type="submit"
                  disabled={isLoading}
                >
                  {isLoading ? "Resetting..." : "Reset Password"}
                </button>
              </form>
            ) : (
              <form autoComplete="off" className="flex flex-col gap-5" onSubmit={handleRequestOtp}>
                <div className="space-y-1">
                  <label className="text-xs font-bold text-zinc-500 uppercase tracking-wider">Enter Email</label>
                  <input
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    required
                    readOnly={isLoading}
                    className="w-full px-4 py-3 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary transition-all"
                  />
                </div>
                <button 
                  className="w-full py-3.5 rounded-lg border-none bg-primary text-white font-bold cursor-pointer hover:bg-teal-700 transition-all disabled:opacity-50" 
                  type="submit"
                  disabled={isLoading}
                >
                  {isLoading ? "Sending..." : "Send OTP"}
                </button>
              </form>
            )}
            <div className="mt-8 text-center text-sm">
              <Link href="/Signup" className="text-primary font-bold hover:underline mx-2">Sign up</Link>
              <span className="text-zinc-400">|</span>
              <Link href="/login" className="text-primary font-bold hover:underline mx-2">Login</Link>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}