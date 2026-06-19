"use client";
import { useEffect, useState, useCallback } from "react";
import { useRouter } from "next/navigation";
import { getCookie, attemptRefresh } from "@/lib/api";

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
