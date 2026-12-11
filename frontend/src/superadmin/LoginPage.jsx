"use client";

import React, { useState } from "react";
import { useRouter } from "next/navigation";
import { ShieldCheck, Eye, EyeOff, AlertCircle } from "lucide-react";
import { saFetch, setSaToken } from "./saApi";

export default function LoginPage() {
  const router = useRouter();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [isNotConfigured, setIsNotConfigured] = useState(false);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");
    setIsNotConfigured(false);
    setLoading(true);

    try {
      const data = await saFetch("/api/superadmin/login", {
        method: "POST",
        body: { username, password },
      });
      if (data?.access_token) {
        setSaToken(data.access_token);
        router.push("/superadmin");
      } else {
        setError("Unexpected login response from server.");
      }
    } catch (err) {
      if (err?.status === 503) {
        setIsNotConfigured(true);
        setError("Superadmin not configured");
      } else {
        setError(err?.message || "Invalid credentials");
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-background-light dark:bg-background-dark px-4 py-12 font-sans antialiased">
      <div className="w-full max-w-md bg-surface-light dark:bg-surface-dark border border-zinc-200 dark:border-zinc-800 rounded-2xl shadow-sm p-8 space-y-6">
        <div className="flex flex-col items-center text-center space-y-2">
          <div className="w-12 h-12 rounded-xl bg-primary/10 text-primary flex items-center justify-center">
            <ShieldCheck size={26} />
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-zinc-900 dark:text-white">
            EZTRACK Superadmin
          </h1>
          <p className="text-sm text-zinc-500 dark:text-zinc-400">
            Platform administration console sign in
          </p>
        </div>

        {error && (
          <div
            role="alert"
            className={`flex items-start gap-2.5 p-3.5 rounded-xl border text-sm ${
              isNotConfigured
                ? "bg-amber-50 dark:bg-amber-900/20 border-amber-200 dark:border-amber-800 text-amber-800 dark:text-amber-300"
                : "bg-rose-50 dark:bg-rose-900/20 border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300"
            }`}
          >
            <AlertCircle size={18} className="shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold">{error}</p>
              {isNotConfigured && (
                <p className="text-xs mt-1 opacity-90">
                  Set SUPERADMIN_USERNAME and SUPERADMIN_PASSWORD_HASH on the backend to enable superadmin login.
                </p>
              )}
            </div>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div>
            <label
              htmlFor="sa-username"
              className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1.5"
            >
              Username
            </label>
            <input
              id="sa-username"
              type="text"
              data-testid="sa-login-username"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              required
              autoComplete="username"
              placeholder="superadmin"
              disabled={loading}
              className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-4 py-2.5 text-sm text-zinc-900 dark:text-white focus:ring-2 focus:ring-primary focus:border-transparent outline-none transition-all"
            />
          </div>

          <div>
            <label
              htmlFor="sa-password"
              className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1.5"
            >
              Password
            </label>
            <div className="relative">
              <input
                id="sa-password"
                type={showPassword ? "text" : "password"}
                data-testid="sa-login-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                autoComplete="current-password"
                placeholder="••••••••••••"
                disabled={loading}
                className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-4 py-2.5 pr-11 text-sm text-zinc-900 dark:text-white focus:ring-2 focus:ring-primary focus:border-transparent outline-none transition-all"
              />
              <button
                type="button"
                onClick={() => setShowPassword((prev) => !prev)}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 cursor-pointer"
                aria-label={showPassword ? "Hide password" : "Show password"}
              >
                {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
              </button>
            </div>
          </div>

          <button
            type="submit"
            data-testid="sa-login-submit"
            disabled={loading}
            className="w-full py-2.5 px-4 rounded-lg bg-primary hover:bg-green-700 text-white font-semibold text-sm transition-colors cursor-pointer disabled:opacity-50"
          >
            {loading ? "Signing in..." : "Sign In"}
          </button>
        </form>
      </div>
    </div>
  );
}
