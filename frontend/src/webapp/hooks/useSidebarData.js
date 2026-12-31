"use client";
import { useState, useEffect, useRef, useCallback } from 'react';
import { useToast } from "@/context/ToastContext";
import {
  LayoutDashboard, BarChart2, UserCheck, Users, Package, BookOpen, Upload,
  DollarSign, Utensils, Calendar, Settings, History, ShieldCheck, CreditCard,
} from 'lucide-react';

const BASE_ITEMS = [
  { name: 'Dashboard', icon: LayoutDashboard, dropdownItems: [] },
  { name: 'Analytics', icon: BarChart2, dropdownItems: [] },
  { name: 'Billing', label: 'Billing', icon: UserCheck, dropdownItems: [] },
  { name: 'AllMember', label: 'Members', icon: Users, dropdownItems: [] },
  { name: 'Protein', label: 'Supplements', icon: Package, dropdownItems: [] },
  { name: 'Khata', label: 'Khata', icon: BookOpen, dropdownItems: [] },
  { name: 'Finance', icon: DollarSign, dropdownItems: ['Invoices', 'Expenses'] },
  { name: 'Bmi', label: 'diet', icon: Utensils, dropdownItems: [] },
  { name: 'Attendance', icon: Calendar, dropdownItems: ['Attendance data', 'Add face'] },
  { name: 'Settings', icon: Settings, dropdownItems: [] },
  { name: 'AuditLogs', icon: History, dropdownItems: [] },
];

const MIGRATION_ITEM = { name: 'Migration', label: 'Migration', icon: Upload, dropdownItems: [] };

const SUBSCRIPTION_ITEM = { name: 'Subscription', icon: CreditCard, dropdownItems: [] };

const STAFF_ITEM = {
  name: 'Staff',
  icon: ShieldCheck,
  dropdownItems: ['All Staff', 'Staff Performance'],
};

// WA-05: Shared hook — eliminates duplicated fetchUser / fetchGymDetails / handleLogout
// logic between WebappSidebar and MobileSidebar.
import { api, clearSettingsCache, handleUnauthorized } from '@/lib/api';

// Share one branch-details request in flight. React runs effects two times in
// development, and each request can give a new signed logo link.
let branchRequest = null;
const loadBranchDetails = (options) => {
  if (!branchRequest) {
    branchRequest = api
      .get('/api/branch-details?include_logo=true', options)
      .finally(() => { branchRequest = null; });
  }
  return branchRequest;
};

// WA-05: Shared hook — eliminates duplicated fetchUser / fetchGymDetails / handleLogout
// logic between WebappSidebar and MobileSidebar.
export default function useSidebarData() {
  const { showToast } = useToast();
  const [userRole, setUserRole] = useState(null);
  const [gymInfo, setGymInfo] = useState({ gymName: 'EZTRACK', slogan: '' });
  const [gymLogoUrl, setGymLogoUrl] = useState(null);
  const gymLogoUrlRef = useRef(null);
  const hasRetriedLogoRef = useRef(false);
  const isRetryingLogoRef = useRef(false);

  const updateLogoUrl = useCallback((url) => {
    gymLogoUrlRef.current = url;
    setGymLogoUrl(url);
  }, []);

  useEffect(() => {
    const fetchUser = async (options = {}) => {
      try {
        const token = localStorage.getItem('eztracker_jwt_access_control_token');
        if (!token) return;
        const res = await api.get('/api/auth/me', options);
        if (res.ok) {
          setUserRole(res.data.role);
        }
      } catch (e) {
        console.error('Failed to fetch user role', e);
      }
    };

    const fetchGymDetails = async (options) => {
      try {
        const token = localStorage.getItem('eztracker_jwt_access_control_token');
        if (!token) return;
        const res = await loadBranchDetails(options);
        if (res.ok) {
          const data = res.data;
          setGymInfo({ gymName: data.gymName || 'EZTRACK', slogan: data.slogan || '' });
          updateLogoUrl(data.hasLogo && data.logoUrl ? data.logoUrl : null);
        }
      } catch (e) {
        console.error('Failed to fetch gym details', e);
      }
    };

    const handleAccountUpdated = () => {
      branchRequest = null;
      fetchUser({ skipCache: true, cache: 'no-store' });
      fetchGymDetails({ skipCache: true, cache: 'no-store' });
    };

    fetchUser();
    fetchGymDetails();
    window.addEventListener('ezt-account-updated', handleAccountUpdated);
    return () => {
      window.removeEventListener('ezt-account-updated', handleAccountUpdated);
    };
  }, [updateLogoUrl]);

  const handleLogoLoad = useCallback(() => {
    // Allow one new retry after a successful image load.
    hasRetriedLogoRef.current = false;
  }, []);

  const handleLogoError = useCallback(async () => {
    if (isRetryingLogoRef.current) return;
    if (hasRetriedLogoRef.current) {
      updateLogoUrl(null);
      return;
    }

    // Reload branch details once on image error, then fall back to the gym name.
    hasRetriedLogoRef.current = true;
    isRetryingLogoRef.current = true;
    const failedUrl = gymLogoUrlRef.current;

    try {
      const token = localStorage.getItem('eztracker_jwt_access_control_token');
      if (!token) {
        updateLogoUrl(null);
        return;
      }
      const res = await loadBranchDetails({ skipCache: true });
      if (res.ok && res.data) {
        const data = res.data;
        setGymInfo({ gymName: data.gymName || 'EZTRACK', slogan: data.slogan || '' });
        const nextLogoUrl = data.hasLogo && data.logoUrl ? data.logoUrl : null;
        if (!nextLogoUrl || nextLogoUrl === failedUrl) {
          updateLogoUrl(null);
        } else {
          updateLogoUrl(nextLogoUrl);
        }
      } else {
        updateLogoUrl(null);
      }
    } catch (e) {
      console.error('Failed to reload gym logo', e);
      updateLogoUrl(null);
    } finally {
      isRetryingLogoRef.current = false;
    }
  }, [updateLogoUrl]);

  const withSubscription = userRole === 'OWNER'
    ? [...BASE_ITEMS.slice(0, 10), SUBSCRIPTION_ITEM, ...BASE_ITEMS.slice(10)]
    : BASE_ITEMS;

  const allItems =
    userRole === 'OWNER' || userRole === 'MANAGER'
      ? [...withSubscription.slice(0, 7), STAFF_ITEM, ...withSubscription.slice(7)]
      : withSubscription;

  const withMigration = userRole === 'OWNER'
    ? (() => {
        const khataIdx = allItems.findIndex(item => item.name === 'Khata');
        if (khataIdx === -1) return [...allItems, MIGRATION_ITEM];
        return [...allItems.slice(0, khataIdx + 1), MIGRATION_ITEM, ...allItems.slice(khataIdx + 1)];
      })()
    : allItems;

  const sidebarItems = userRole === 'STAFF'
    ? withMigration.filter(item => {
        const name = item.name.toLowerCase();
        return name !== 'analytics' &&
               name !== 'settings' &&
               name !== 'staff' &&
               name !== 'protein' &&
               name !== 'khata' &&
               name !== 'migration' &&
               name !== 'allmember' &&
               name !== 'finance' &&
               name !== 'attendance' &&
               name !== 'auditlogs';
      })
    : withMigration;

  const handleLogout = async () => {
    await handleUnauthorized();
  };

  return { userRole, gymInfo, gymLogoUrl, sidebarItems, handleLogout, handleLogoError, handleLogoLoad };
}
