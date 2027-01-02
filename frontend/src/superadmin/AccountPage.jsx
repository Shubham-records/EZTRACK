"use client";

import React, { useEffect, useState } from "react";
import { AlertCircle, CheckCircle2, KeyRound, User } from "lucide-react";
import { storeAuthTokens } from "@/lib/api";
import { saFetch } from "./saApi";

export default function AccountPage() {
  const [username, setUsername] = useState("");
  const [loadingMe, setLoadingMe] = useState(true);
  const [savingUsername, setSavingUsername] = useState(false);
  const [usernameMsg, setUsernameMsg] = useState({ type: "", text: "" });

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [savingPassword, setSavingPassword] = useState(false);
  const [passwordMsg, setPasswordMsg] = useState({ type: "", text: "" });

  useEffect(() => {
    let cancelled = false;
    saFetch("/api/superadmin/me")
      .then((data) => {
        if (!cancelled && data?.username) {
          setUsername(data.username);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setUsernameMsg({
            type: "error",
            text: err?.message || "Failed to load account",
          });
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingMe(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleUsernameSubmit = async (e) => {
    e.preventDefault();
    setUsernameMsg({ type: "", text: "" });
    const cleaned = username.trim();
    if (!cleaned || /\s/.test(cleaned)) {
      setUsernameMsg({
        type: "error",
        text: "Username must be non-empty and contain no spaces.",
      });
      return;
    }

    setSavingUsername(true);
    try {
      const updated = await saFetch("/api/superadmin/me", {
        method: "PATCH",
        body: { username: cleaned },
      });
      setUsername(updated?.username || cleaned);
      setUsernameMsg({ type: "success", text: "Username updated." });
    } catch (err) {
      setUsernameMsg({
        type: "error",
        text: err?.message || "Failed to update username",
      });
    } finally {
      setSavingUsername(false);
    }
  };

  const handlePasswordSubmit = async (e) => {
    e.preventDefault();
    setPasswordMsg({ type: "", text: "" });

    if (newPassword.length < 10) {
      setPasswordMsg({
        type: "error",
        text: "New password must be at least 10 characters.",
      });
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordMsg({
        type: "error",
        text: "New password and confirmation do not match.",
      });
      return;
    }

    setSavingPassword(true);
    try {
      const res = await saFetch("/api/superadmin/change-password", {
        method: "POST",
        body: { currentPassword, newPassword },
        credentials: "include", // The answer replaces the session cookies.
      });
      storeAuthTokens(res);
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setPasswordMsg({
        type: "success",
        text: res?.message || "Password updated successfully.",
      });
    } catch (err) {
      setPasswordMsg({
        type: "error",
        text: err?.message || "Failed to update password",
      });
    } finally {
      setSavingPassword(false);
    }
  };

  return (
    <div className="space-y-6 max-w-2xl">
      <div>
        <h1 className="text-2xl font-bold text-zinc-900 dark:text-white tracking-tight">
          Superadmin Account
        </h1>
        <p className="text-sm text-zinc-500 dark:text-zinc-400">
          Update your platform superadmin username or password.
        </p>
      </div>

      {/* Username Form */}
      <section className="bg-surface-light dark:bg-surface-dark p-6 rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm space-y-4">
        <div className="flex items-center gap-2 text-zinc-900 dark:text-white font-bold">
          <User size={18} className="text-primary" />
          <h2>Change Username</h2>
        </div>

        {usernameMsg.text && (
          <div
            className={`flex items-center gap-2 p-3 rounded-lg border text-sm ${
              usernameMsg.type === "success"
                ? "bg-emerald-50 dark:bg-emerald-900/20 border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300"
                : "bg-rose-50 dark:bg-rose-900/20 border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300"
            }`}
          >
            {usernameMsg.type === "success" ? (
              <CheckCircle2 size={16} className="shrink-0" />
            ) : (
              <AlertCircle size={16} className="shrink-0" />
            )}
            <span>{usernameMsg.text}</span>
          </div>
        )}

        <form onSubmit={handleUsernameSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1.5">
              Username
            </label>
            <input
              type="text"
              required
              disabled={loadingMe || savingUsername}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-4 py-2.5 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
            />
          </div>
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={loadingMe || savingUsername}
              className="px-4 py-2 rounded-lg bg-primary hover:bg-green-700 text-white text-sm font-semibold cursor-pointer disabled:opacity-50"
            >
              {savingUsername ? "Saving..." : "Update Username"}
            </button>
          </div>
        </form>
      </section>

      {/* Password Form */}
      <section className="bg-surface-light dark:bg-surface-dark p-6 rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm space-y-4">
        <div className="flex items-center gap-2 text-zinc-900 dark:text-white font-bold">
          <KeyRound size={18} className="text-primary" />
          <h2>Change Password</h2>
        </div>

        {passwordMsg.text && (
          <div
            className={`flex items-center gap-2 p-3 rounded-lg border text-sm ${
              passwordMsg.type === "success"
                ? "bg-emerald-50 dark:bg-emerald-900/20 border-emerald-200 dark:border-emerald-800 text-emerald-700 dark:text-emerald-300"
                : "bg-rose-50 dark:bg-rose-900/20 border-rose-200 dark:border-rose-800 text-rose-700 dark:text-rose-300"
            }`}
          >
            {passwordMsg.type === "success" ? (
              <CheckCircle2 size={16} className="shrink-0" />
            ) : (
              <AlertCircle size={16} className="shrink-0" />
            )}
            <span>{passwordMsg.text}</span>
          </div>
        )}

        <form onSubmit={handlePasswordSubmit} className="space-y-4">
          <div>
            <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1.5">
              Current Password
            </label>
            <input
              type="password"
              required
              autoComplete="current-password"
              value={currentPassword}
              onChange={(e) => setCurrentPassword(e.target.value)}
              className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-4 py-2.5 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
            />
          </div>
          <div>
            <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1.5">
              New Password (minimum 10 characters)
            </label>
            <input
              type="password"
              required
              minLength={10}
              autoComplete="new-password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-4 py-2.5 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
            />
          </div>
          <div>
            <label className="block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1.5">
              Confirm New Password
            </label>
            <input
              type="password"
              required
              minLength={10}
              autoComplete="new-password"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              className="w-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 rounded-lg px-4 py-2.5 text-sm text-zinc-900 dark:text-white outline-none focus:ring-2 focus:ring-primary"
            />
          </div>
          <div className="flex justify-end">
            <button
              type="submit"
              disabled={savingPassword}
              className="px-4 py-2 rounded-lg bg-primary hover:bg-green-700 text-white text-sm font-semibold cursor-pointer disabled:opacity-50"
            >
              {savingPassword ? "Updating..." : "Update Password"}
            </button>
          </div>
        </form>
      </section>
    </div>
  );
}
