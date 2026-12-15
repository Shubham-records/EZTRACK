"use client";
import React, { createContext, useContext, useState, useCallback, useRef, useEffect } from 'react';
import Toast from '@/components/Toast';

const ToastContext = createContext();

export function ToastProvider({ children }) {
    const [toast, setToast] = useState(null);
    const timeoutRef = useRef(null);

    const showToast = useCallback((message, type = 'info') => {
        // A READ_ONLY (423) message from lib/api.js stays for 3 s. During that time a
        // generic error toast from the calling screen ("Failed to add expense") must not replace it.
        if (typeof window !== 'undefined' && type === 'error') {
            const ro = window.__eztReadOnlyToast;
            if (ro && Date.now() < ro.until && message !== ro.message) return;
        }
        if (timeoutRef.current) {
            clearTimeout(timeoutRef.current);
        }
        setToast({ message, type });
        timeoutRef.current = setTimeout(() => {
            setToast(null);
            timeoutRef.current = null;
        }, 10000); // Auto dismiss after 10 seconds
    }, []);

    useEffect(() => {
        if (typeof window === 'undefined') return;
        window.__eztShowToast = showToast;
        return () => {
            if (window.__eztShowToast === showToast) {
                delete window.__eztShowToast;
            }
        };
    }, [showToast]);

    const hideToast = useCallback(() => {
        if (timeoutRef.current) {
            clearTimeout(timeoutRef.current);
            timeoutRef.current = null;
        }
        setToast(null);
    }, []);

    return (
        <ToastContext.Provider value={{ showToast }}>
            {children}
            {toast && (
                <Toast
                    message={toast.message}
                    type={toast.type}
                    onClose={hideToast}
                />
            )}
        </ToastContext.Provider>
    );
}

export function useToast() {
    const context = useContext(ToastContext);
    if (!context) {
        throw new Error('useToast must be used within a ToastProvider');
    }
    return context;
}
