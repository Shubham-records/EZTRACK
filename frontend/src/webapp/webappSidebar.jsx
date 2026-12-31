"use client";
import React, { useState } from 'react';
import { useRouter } from 'next/navigation';
import Image from 'next/image';
import logo from "../assets/logo.png";
import {
  Activity,
  ChevronDown,
  ChevronRight,
  LogOut,
  PanelLeftClose,
  PanelLeftOpen,
  UserCircle
} from 'lucide-react';
import useSidebarData from './hooks/useSidebarData';

export default function WebappSidebar({ selectedPage, clickedBUTTON }) {
  const router = useRouter();
  const { userRole, gymInfo, gymLogoUrl, sidebarItems, handleLogout, handleLogoError, handleLogoLoad } = useSidebarData();
  const [selectedItem, setSelectedItem] = useState('Dashboard');
  const [openDropdown, setOpenDropdown] = useState(null);
  const [isCollapsed, setIsCollapsed] = useState(false);

  // Synchronize sidebar selection with selectedPage
  React.useEffect(() => {
    if (selectedPage === 'MyAccount') {
      setSelectedItem('MyAccount');
      return;
    }
    if (!selectedPage || !sidebarItems) return;

    // Find if the selectedPage matches any main item name
    const mainItem = sidebarItems.find(item => item.name === selectedPage);
    if (mainItem && mainItem.dropdownItems.length === 0) {
      setSelectedItem(selectedPage);
      return;
    }

    // Otherwise, check if it matches a dropdown item of any main item
    for (const item of sidebarItems) {
      for (const dropItem of item.dropdownItems) {
        const dropValue = dropItem.replace(/\s+/g, '');
        if (dropValue === selectedPage) {
          setSelectedItem(`${item.name} - ${dropItem}`);
          setOpenDropdown(item.name);
          return;
        }
      }
    }
  }, [selectedPage, sidebarItems]);

  const handleItemClick = (itemName) => {
    setSelectedItem(itemName);
    setOpenDropdown(openDropdown === itemName ? null : itemName);

    const item = sidebarItems.find(item => item.name === itemName);
    if (!item.dropdownItems.length) {
      clickedBUTTON(itemName);
    }
  };

  const handleDropdownItemClick = (itemName, dropdownItem) => {
    setSelectedItem(`${itemName} - ${dropdownItem}`);
    clickedBUTTON(dropdownItem.replace(/\s+/g, ''));
  };

  return (
    <aside className={`flex-shrink-0 bg-surface-light dark:bg-surface-dark border-r border-zinc-200 dark:border-zinc-800 flex flex-col z-20 h-screen transition-all duration-300 ${isCollapsed ? 'w-20' : 'w-64'}`}>
      {/* Header */}
      <div className={`h-16 flex items-center ${isCollapsed ? 'justify-center' : 'justify-between px-4'} border-b border-zinc-100 dark:border-zinc-800`}>
        {!isCollapsed && (
          <div className="flex items-center overflow-hidden">
            {gymLogoUrl ? (
              <div className="h-10 max-w-[160px] flex items-center">
                <img
                  src={gymLogoUrl}
                  alt="Logo"
                  data-testid="sidebar-logo"
                  onError={handleLogoError}
                  onLoad={handleLogoLoad}
                  className="h-full w-auto object-contain"
                />
              </div>
            ) : (
              <h1 className="font-bold text-lg tracking-tight text-zinc-900 dark:text-white truncate">
                {gymInfo.gymName || 'EZTRACK'}
              </h1>
            )}
          </div>
        )}
        <button
          onClick={() => setIsCollapsed(!isCollapsed)}
          className={`p-1.5 rounded-md text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors focus:outline-none ${!isCollapsed && 'ml-2 shrink-0'}`}
          title={isCollapsed ? "Expand Sidebar" : "Collapse Sidebar"}
        >
          {isCollapsed ? <PanelLeftOpen size={20} /> : <PanelLeftClose size={20} />}
        </button>
      </div>

      {/* Navigation */}
      <nav className={`flex-1 overflow-y-auto py-6 ${isCollapsed ? 'px-2' : 'px-3'} space-y-1`}>
        {sidebarItems.map((item) => {
          const isActive = selectedItem === item.name || (item.dropdownItems.length > 0 && String(selectedItem).startsWith(item.name));
          const Icon = item.icon || Activity;

          return (
            <div key={item.name} title={isCollapsed ? (item.label || item.name) : undefined}>
              <button
                className={`w-full group flex items-center ${isCollapsed ? 'justify-center py-3' : 'justify-between px-3 py-2.5'} text-sm font-medium rounded-md transition-colors ${isActive
                  ? 'bg-primary/10 text-primary'
                  : 'text-zinc-600 dark:text-zinc-400 hover:bg-zinc-50 dark:hover:bg-zinc-800/50 hover:text-zinc-900 dark:hover:text-white'
                  }`}
                onClick={() => {
                  if (isCollapsed && item.dropdownItems.length > 0) {
                    setIsCollapsed(false);
                    setOpenDropdown(item.name);
                    setSelectedItem(item.name);
                  } else {
                    handleItemClick(item.name);
                  }
                }}
              >
                <div className="flex items-center overflow-hidden">
                  <Icon className={`${isCollapsed ? '' : 'mr-3'} h-5 w-5 shrink-0 ${isActive ? 'text-primary' : 'text-zinc-400 group-hover:text-primary transition-colors'}`} />
                  {!isCollapsed && <span className="truncate">{item.label || item.name}</span>}
                </div>
                {!isCollapsed && item.dropdownItems.length > 0 && (
                  openDropdown === item.name ? <ChevronDown size={16} className="shrink-0" /> : <ChevronRight size={16} className="shrink-0" />
                )}
              </button>

              {/* Dropdown Items */}
              {!isCollapsed && openDropdown === item.name && item.dropdownItems.length > 0 && (
                <div className="mt-1 ml-4 space-y-1 border-l-2 border-zinc-100 dark:border-zinc-800 pl-2">
                  {item.dropdownItems.map((dropdownItem) => {
                    const isDropdownActive = selectedItem === `${item.name} - ${dropdownItem}`;
                    return (
                      <button
                        key={dropdownItem}
                        className={`w-full flex items-center px-3 py-2 text-xs font-medium rounded-md transition-colors ${isDropdownActive
                          ? 'text-primary bg-primary/5'
                          : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-white hover:bg-zinc-50 dark:hover:bg-zinc-800/50'
                          }`}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDropdownItemClick(item.name, dropdownItem)
                        }}
                      >
                        {dropdownItem}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </nav>

      {/* Footer / My Account / Logout */}
      <div className={`border-t border-zinc-200 dark:border-zinc-800 ${isCollapsed ? 'p-2' : 'p-4'} space-y-1`}>
        <button
          type="button"
          onClick={() => clickedBUTTON('MyAccount')}
          title={isCollapsed ? "My Account" : undefined}
          aria-label="My Account"
          className={`w-full group flex items-center ${isCollapsed ? 'justify-center py-3' : 'px-3 py-2.5'} text-sm font-medium rounded-md transition-colors ${
            selectedPage === 'MyAccount'
              ? 'bg-primary/10 text-primary'
              : 'text-zinc-600 dark:text-zinc-400 hover:bg-zinc-50 dark:hover:bg-zinc-800/50 hover:text-zinc-900 dark:hover:text-white'
          }`}
        >
          <UserCircle className={`${isCollapsed ? '' : 'mr-3'} h-5 w-5 transition-colors ${selectedPage === 'MyAccount' ? 'text-primary' : 'text-zinc-400 group-hover:text-primary'}`} />
          {!isCollapsed && <span>My Account</span>}
        </button>
        <button
          onClick={handleLogout}
          title={isCollapsed ? "Log Out" : undefined}
          className={`w-full group flex items-center ${isCollapsed ? 'justify-center py-3' : 'px-3 py-2.5'} text-sm font-medium rounded-md text-zinc-600 dark:text-zinc-400 hover:bg-red-50 dark:hover:bg-red-900/10 hover:text-red-600 dark:hover:text-red-400 transition-colors`}
        >
          <LogOut className={`${isCollapsed ? '' : 'mr-3'} h-5 w-5 text-zinc-400 group-hover:text-red-500 transition-colors`} />
          {!isCollapsed && <span>Log Out</span>}
        </button>
      </div>
    </aside>
  );
}