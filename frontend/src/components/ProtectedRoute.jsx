"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

/**
 * AUDIT-FIX (AUTH-02): Decode JWT and check `exp` claim before rendering.
 * Previously only checked token existence — expired tokens showed dashboard
 * briefly before first API call returned 401.
 */
function isTokenValid(token) {
    try {
        // JWT is base64url-encoded: header.payload.signature
        const payload = JSON.parse(atob(token.split('.')[1]));
        if (!payload.exp) return false;
        // exp is in seconds, Date.now() is in milliseconds
        // Add 30s buffer to avoid edge-case expiry during page load
        return payload.exp * 1000 > Date.now() + 30000;
    } catch {
        return false;
    }
}

export default function ProtectedRoute({ children }) {
    const router = useRouter();
    const [isAuthenticated, setIsAuthenticated] = useState(false);

    useEffect(() => {
        // Check if window is defined (client-side)
        if (typeof window !== "undefined") {
            const token = localStorage.getItem("eztracker_jwt_access_control_token");
            if (!token || !isTokenValid(token)) {
                // Clear stale tokens before redirecting
                localStorage.removeItem("eztracker_jwt_access_control_token");
                localStorage.removeItem("eztracker_jwt_databaseName_control_token");
                router.push("/login");
            } else {
                setIsAuthenticated(true);
            }
        }
    }, [router]);

    // Prevent flashing content by only rendering children when authenticated
    if (!isAuthenticated) {
        return null;
    }

    return children;
}
