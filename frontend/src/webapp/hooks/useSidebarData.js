"use client";
import { useState, useEffect } from 'react';
import { useToast } from "@/context/ToastContext";
import {
  LayoutDashboard, BarChart2, UserCheck, Users, Package,
  DollarSign, Utensils, Calendar, Settings, History, ShieldCheck,
} from 'lucide-react';

const BASE_ITEMS = [
  { name: 'Dashboard',  icon: LayoutDashboard, dropdownItems: [] },
  { name: 'Analytics',  icon: BarChart2,        dropdownItems: [] },
  { name: 'Billing',    label: 'Registration',  icon: UserCheck, dropdownItems: [] },
  { name: 'AllMember',  label: 'Members',       icon: Users,     dropdownItems: [] },
  { name: 'Protein',    label: 'Supplements',   icon: Package,   dropdownItems: [] },
  { name: 'Finance',    icon: DollarSign,       dropdownItems: ['Invoices', 'Expenses'] },
  { name: 'Bmi',        label: 'diet',          icon: Utensils,  dropdownItems: [] },
  { name: 'Attendance', icon: Calendar,         dropdownItems: ['Attendance data', 'Add face'] },
  { name: 'Settings',   icon: Settings,         dropdownItems: [] },
  { name: 'AuditLogs',  icon: History,          dropdownItems: [] },
];

const STAFF_ITEM = {
  name: 'Staff',
  icon: ShieldCheck,
  dropdownItems: ['All Staff', 'Add Staff', 'Staff Performance'],
};

// WA-05: Shared hook — eliminates duplicated fetchUser / fetchGymDetails / handleLogout
// logic between WebappSidebar and MobileSidebar.
export default function useSidebarData() {
  const { showToast } = useToast();
  const [userRole, setUserRole]   = useState(null);
  const [gymInfo, setGymInfo]     = useState({ gymName: 'EZTRACK', slogan: '' });
  const [gymLogoUrl, setGymLogoUrl] = useState(null);

  useEffect(() => {
    const fetchUser = async () => {
      try {
        const token = localStorage.getItem('eztracker_jwt_access_control_token');
        if (!token) return;
        const res = await fetch('/api/auth/me', { credentials: 'include' });
        if (res.ok) {
          const user = await res.json();
          setUserRole(user.role);
        }
      } catch (e) {
        console.error('Failed to fetch user role', e);
      }
    };

    const fetchGymDetails = async () => {
      try {
        const token = localStorage.getItem('eztracker_jwt_access_control_token');
        if (!token) return;
        const res = await fetch('/api/branch-details?include_logo=true', {
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
        });
        if (res.ok) {
          const data = await res.json();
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

  const sidebarItems =
    userRole === 'OWNER' || userRole === 'MANAGER'
      ? [...BASE_ITEMS.slice(0, 6), STAFF_ITEM, ...BASE_ITEMS.slice(6)]
      : BASE_ITEMS;

  const handleLogout = async () => {
    try {
      const response = await fetch('/api/auth/logout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
      });
      if (response.ok) {
        localStorage.removeItem('eztracker_jwt_access_control_token');
        localStorage.removeItem('eztracker_jwt_databaseName_control_token');
        window.location.href = '/login';
      } else {
        showToast('Failed to log out. Please try again.', 'error');
      }
    } catch {
      showToast('An error occurred while logging out. Please try again.', 'error');
    }
  };

  return { userRole, gymInfo, gymLogoUrl, sidebarItems, handleLogout };
}
