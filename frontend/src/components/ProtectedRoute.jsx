"use client";
import { useEffect, useState, useCallback } from "react";
import { useRouter } from "next/navigation";
import { getCookie } from "@/lib/api";

// SEC-01: stores only the exp timestamp (ms) — NOT the full JWT — so XSS cannot
// pivot via localStorage. All other components only check key presence.
const TOKEN_KEY = "eztracker_jwt_access_control_token";
const REFRESH_THRESHOLD_MS = 5 * 60 * 1000; // 5 minutes
const CHECK_INTERVAL_MS = 4 * 60 * 1000;    // 4 minutes

function getStoredExpMs() {
    try {
        const v = localStorage.getItem(TOKEN_KEY);
        return v ? parseInt(v, 10) : 0;
    } catch {
        return 0;
    }
}

function isSessionValid() {
    return getStoredExpMs() > Date.now() + 30_000;
}

function storeSessionExp(jwtToken) {
    // Extract only the exp claim and persist as an integer string.
    try {
        const payload = JSON.parse(atob(jwtToken.split(".")[1]));
        localStorage.setItem(TOKEN_KEY, String((payload.exp || 0) * 1000));
    } catch {
        localStorage.removeItem(TOKEN_KEY);
    }
}

let refreshPromise = null;

async function attemptRefresh() {
    if (refreshPromise) {
        return refreshPromise;
    }

    refreshPromise = (async () => {
        try {
            const backendUrl = process.env.NEXT_PUBLIC_API_URL || "";
            const csrfToken = getCookie("csrf_token");
            const headers = { "Content-Type": "application/json" };
            if (csrfToken) {
                headers["X-CSRF-Token"] = csrfToken;
            }
            const res = await fetch(`${backendUrl}/api/auth/refresh`, {
                method: "POST",
                credentials: "include",
                headers,
            });
            if (!res.ok) return false;
            const data = await res.json();
            if (data.csrf_token) {
                document.cookie = `csrf_token=${data.csrf_token}; path=/; max-age=604800; SameSite=Lax; Secure`;
            }
            if (data.access_token) {
                storeSessionExp(data.access_token);
                return true;
            }
            return false;
        } catch {
            return false;
        } finally {
            refreshPromise = null;
        }
    })();

    return refreshPromise;
}

export default function ProtectedRoute({ children }) {
    const router = useRouter();
    const [isAuthenticated, setIsAuthenticated] = useState(false);

    const checkAndRefresh = useCallback(async () => {
        if (typeof window === "undefined") return;

        if (!isSessionValid()) {
            const refreshed = await attemptRefresh();
            if (!refreshed) {
                localStorage.removeItem(TOKEN_KEY);
                router.push("/login");
                return;
            }
        } else {
            const remainingMs = getStoredExpMs() - Date.now();
            if (remainingMs < REFRESH_THRESHOLD_MS) {
                await attemptRefresh();
            }
        }
        setIsAuthenticated(true);
    }, [router]);

    useEffect(() => {
        checkAndRefresh();
        const interval = setInterval(checkAndRefresh, CHECK_INTERVAL_MS);
        return () => clearInterval(interval);
    }, [checkAndRefresh]);

    if (!isAuthenticated) {
        return null;
    }

    return children;
}
