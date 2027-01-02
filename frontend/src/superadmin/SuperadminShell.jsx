"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  LayoutDashboard,
  Building2,
  CreditCard,
  Ticket,
  MessageSquare,
  Settings,
  UserCog,
  LogOut,
  ShieldCheck,
  Menu,
  X,
  Sun,
  Moon,
} from "lucide-react";
import { getSessionRole, handleUnauthorized } from "@/lib/api";
import { saFetch } from "./saApi";

const NAV_ITEMS = [
  { name: "dashboard", label: "Dashboard", href: "/superadmin", icon: LayoutDashboard },
  { name: "gyms", label: "Gyms", href: "/superadmin/gyms", icon: Building2 },
  { name: "plans", label: "Plans", href: "/superadmin/plans", icon: CreditCard },
  { name: "coupons", label: "Coupons", href: "/superadmin/coupons", icon: Ticket },
  { name: "whatsapp", label: "WhatsApp", href: "/superadmin/whatsapp", icon: MessageSquare },
  { name: "settings", label: "Settings", href: "/superadmin/settings", icon: Settings },
  { name: "account", label: "Account", href: "/superadmin/account", icon: UserCog },
];

export default function SuperadminShell({ children }) {
  const pathname = usePathname();
  const router = useRouter();
  const [authorized, setAuthorized] = useState(false);
  const [adminUsername, setAdminUsername] = useState("");
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [isDark, setIsDark] = useState(false);

  const isLoginRoute =
    pathname === "/superadmin/login" || pathname === "/superadmin/login/";

  useEffect(() => {
    if (typeof document !== "undefined") {
      setIsDark(document.documentElement.classList.contains("dark"));
    }
  }, []);

  useEffect(() => {
    if (isLoginRoute) {
      setAuthorized(true);
      return;
    }

    const role = getSessionRole();
    if (!role) {
      setAuthorized(false);
      router.replace("/login");
      return;
    }
    if (role !== "superadmin") {
      setAuthorized(false);
      router.replace("/webapp");
      return;
    }

    setAuthorized(true);
    let cancelled = false;
    saFetch("/api/superadmin/me")
      .then((data) => {
        if (!cancelled && data?.username) {
          setAdminUsername(data.username);
        }
      })
      .catch(() => {
        // 401 redirect is handled by saFetch
      });

    return () => {
      cancelled = true;
    };
  }, [isLoginRoute, pathname, router]);

  useEffect(() => {
    if (isLoginRoute || typeof window === "undefined") return;

    const handleStorage = (e) => {
      if (e.storageArea !== window.localStorage) return;
      if (e.key !== null && e.key !== "ezt_access_token") return;

      const role = getSessionRole();
      if (role === "superadmin") return;

      setAuthorized(false);
      router.replace(role === "gym" ? "/webapp" : "/login");
    };

    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, [isLoginRoute, router]);

  const toggleTheme = () => {
    if (typeof document === "undefined") return;
    const next = !document.documentElement.classList.contains("dark");
    document.documentElement.classList.toggle("dark", next);
    setIsDark(next);
  };

  const handleLogout = async () => {
    setMobileMenuOpen(false);
    await handleUnauthorized();
  };

  if (isLoginRoute) {
    return <>{children}</>;
  }

  if (!authorized) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background-light dark:bg-background-dark text-zinc-500">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
      </div>
    );
  }

  const isActiveNav = (item) => {
    if (item.href === "/superadmin") {
      return pathname === "/superadmin" || pathname === "/superadmin/";
    }
    return pathname === item.href || pathname?.startsWith(`${item.href}/`);
  };

  const currentTitle =
    NAV_ITEMS.find((item) => isActiveNav(item))?.label || "Superadmin";

  const sidebarContent = (
    <div className="flex flex-col h-full">
      <div className="h-16 flex items-center justify-between px-4 border-b border-zinc-200 dark:border-zinc-800">
        <Link href="/superadmin" className="flex items-center gap-2.5 min-w-0">
          <div className="w-9 h-9 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
            <ShieldCheck size={20} />
          </div>
          <div className="min-w-0">
            <p className="font-bold text-sm tracking-tight text-zinc-900 dark:text-white truncate">
              EZTRACK
            </p>
            <p className="text-[10px] font-bold uppercase tracking-wider text-primary">
              Superadmin
            </p>
          </div>
        </Link>
        <button
          type="button"
          onClick={() => setMobileMenuOpen(false)}
          className="md:hidden p-1.5 rounded-md text-zinc-500 hover:bg-zinc-100 dark:hover:bg-zinc-800"
          aria-label="Close navigation"
        >
          <X size={18} />
        </button>
      </div>

      <nav className="flex-1 overflow-y-auto py-5 px-3 space-y-1">
        {NAV_ITEMS.map((item) => {
          const active = isActiveNav(item);
          const Icon = item.icon;
          return (
            <Link
              key={item.name}
              href={item.href}
              data-testid={`sa-nav-${item.name}`}
              onClick={() => setMobileMenuOpen(false)}
              className={`w-full group flex items-center px-3 py-2.5 text-sm font-medium rounded-lg transition-colors ${
                active
                  ? "bg-primary/10 text-primary"
                  : "text-zinc-600 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800/60 hover:text-zinc-900 dark:hover:text-white"
              }`}
            >
              <Icon
                className={`mr-3 h-5 w-5 shrink-0 ${
                  active
                    ? "text-primary"
                    : "text-zinc-400 group-hover:text-primary transition-colors"
                }`}
              />
              <span className="truncate">{item.label}</span>
            </Link>
          );
        })}
      </nav>

      <div className="border-t border-zinc-200 dark:border-zinc-800 p-4">
        <button
          type="button"
          onClick={handleLogout}
          data-testid="sa-nav-logout"
          className="w-full group flex items-center px-3 py-2.5 text-sm font-medium rounded-lg text-zinc-600 dark:text-zinc-400 hover:bg-red-50 dark:hover:bg-red-900/10 hover:text-red-600 dark:hover:text-red-400 transition-colors cursor-pointer"
        >
          <LogOut className="mr-3 h-5 w-5 text-zinc-400 group-hover:text-red-500 transition-colors" />
          <span>Logout</span>
        </button>
      </div>
    </div>
  );

  return (
    <div className="flex h-screen overflow-hidden font-sans antialiased bg-background-light dark:bg-background-dark text-zinc-800 dark:text-zinc-200 transition-colors duration-200">
      {/* Desktop Sidebar */}
      <aside className="hidden md:flex w-64 flex-shrink-0 bg-surface-light dark:bg-surface-dark border-r border-zinc-200 dark:border-zinc-800 flex-col z-20 h-screen">
        {sidebarContent}
      </aside>

      {/* Mobile Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 flex md:hidden">
          <div
            className="fixed inset-0 bg-black/50 backdrop-blur-xs"
            onClick={() => setMobileMenuOpen(false)}
          />
          <aside className="relative w-64 max-w-[80vw] bg-surface-light dark:bg-surface-dark border-r border-zinc-200 dark:border-zinc-800 z-10 h-full">
            {sidebarContent}
          </aside>
        </div>
      )}

      <main className="flex-1 flex flex-col min-w-0 overflow-hidden">
        <header className="h-16 flex items-center justify-between px-4 md:px-8 bg-surface-light/80 dark:bg-surface-dark/80 backdrop-blur border-b border-zinc-200 dark:border-zinc-800 sticky top-0 z-10 shrink-0">
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="md:hidden p-1.5 rounded-md text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              aria-label="Open menu"
            >
              <Menu size={20} />
            </button>
            <div className="flex items-center text-sm text-zinc-500 dark:text-zinc-400">
              <Link href="/superadmin" className="hover:text-primary transition-colors">
                Platform
              </Link>
              <span className="mx-2 text-zinc-300 dark:text-zinc-700">/</span>
              <span className="font-semibold text-zinc-900 dark:text-white">
                {currentTitle}
              </span>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={toggleTheme}
              className="p-2 rounded-lg text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors cursor-pointer"
              aria-label="Toggle color theme"
            >
              {isDark ? <Sun size={18} /> : <Moon size={18} />}
            </button>
            {adminUsername && (
              <div className="flex items-center gap-2 px-3 py-1.5 rounded-lg bg-zinc-100 dark:bg-zinc-800 text-xs font-semibold text-zinc-700 dark:text-zinc-200">
                <ShieldCheck size={14} className="text-primary" />
                <span>{adminUsername}</span>
              </div>
            )}
          </div>
        </header>

        <div className="flex-1 overflow-y-auto p-4 md:p-8 stitch-scrollbar">
          <div className="max-w-7xl mx-auto">{children}</div>
        </div>
      </main>
    </div>
  );
}
