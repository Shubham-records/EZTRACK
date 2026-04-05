"use client";
import { useState, useEffect } from 'react';

const MOBILE_BREAKPOINT = 768;

/**
 * Hook that detects whether the current viewport is mobile-sized.
 * Returns { isMobile: boolean, isLoading: boolean }.
 * isLoading is true for a single tick on first mount to prevent layout flash.
 */
export default function useIsMobile() {
  const [isMobile, setIsMobile] = useState(false);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    const mql = window.matchMedia(`(max-width: ${MOBILE_BREAKPOINT}px)`);

    const handleChange = (e) => setIsMobile(e.matches);

    // Initial value
    setIsMobile(mql.matches);
    setIsLoading(false);

    // Listen for viewport changes (resize / orientation)
    mql.addEventListener('change', handleChange);
    return () => mql.removeEventListener('change', handleChange);
  }, []);

  return { isMobile, isLoading };
}
