"use client";
import { useState, useEffect } from 'react';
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

// WA-05: Shared hook — eliminates duplicated fetchUser / fetchGymDetails / handleLogout
// logic between WebappSidebar and MobileSidebar.
export default function useSidebarData() {
  const { showToast } = useToast();
  const [userRole, setUserRole] = useState(null);
  const [gymInfo, setGymInfo] = useState({ gymName: 'EZTRACK', slogan: '' });
  const [gymLogoUrl, setGymLogoUrl] = useState(null);

  useEffect(() => {
    const fetchUser = async () => {
      try {
        const token = localStorage.getItem('eztracker_jwt_access_control_token');
        if (!token) return;
        const res = await api.get('/api/auth/me');
        if (res.ok) {
          setUserRole(res.data.role);
        }
      } catch (e) {
        console.error('Failed to fetch user role', e);
      }
    };

    const fetchGymDetails = async () => {
      try {
        const token = localStorage.getItem('eztracker_jwt_access_control_token');
        if (!token) return;
        const res = await api.get('/api/branch-details?include_logo=true');
        if (res.ok) {
          const data = res.data;
          setGymInfo({ gymName: data.gymName || 'EZTRACK', slogan: data.slogan || '' });
          if (data.hasLogo && data.logoUrl) setGymLogoUrl(data.logoUrl);
        }
      } catch (e) {
        console.error('Failed to fetch gym details', e);
      }
    };

    fetchUser();
    fetchGymDetails();
  }, []);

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

  return { userRole, gymInfo, gymLogoUrl, sidebarItems, handleLogout };
}
