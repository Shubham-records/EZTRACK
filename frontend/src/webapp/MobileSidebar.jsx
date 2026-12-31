"use client";
import React, { useState, useEffect, useRef } from 'react';
import { Activity, ChevronDown, ChevronRight, LogOut, UserCircle, X } from 'lucide-react';
import useSidebarData from './hooks/useSidebarData';

export default function MobileSidebar({ isOpen, onClose, selectedPage, clickedBUTTON }) {
  const { userRole, gymInfo, gymLogoUrl, sidebarItems, handleLogout, handleLogoError, handleLogoLoad } = useSidebarData();
  const [selectedItem, setSelectedItem] = useState('Dashboard');
  const [openDropdown, setOpenDropdown] = useState(null);
  const panelRef = useRef(null);

  // Synchronize sidebar selection with selectedPage
  useEffect(() => {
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

  // Lock body scroll when sidebar is open
  useEffect(() => {
    if (isOpen) {
      document.body.style.overflow = 'hidden';
    } else {
      document.body.style.overflow = '';
    }
    return () => { document.body.style.overflow = ''; };
  }, [isOpen]);

  const handleItemClick = (itemName) => {
    setSelectedItem(itemName);
    setOpenDropdown(openDropdown === itemName ? null : itemName);

    const item = sidebarItems.find(i => i.name === itemName);
    if (!item.dropdownItems.length) {
      clickedBUTTON(itemName);
      onClose();
    }
  };

  const handleDropdownItemClick = (itemName, dropdownItem) => {
    setSelectedItem(`${itemName} - ${dropdownItem}`);
    clickedBUTTON(dropdownItem.replace(/\s+/g, ''));
    onClose();
  };

  return (
    <>
      {/* Backdrop */}
      <div
        className={`fixed inset-0 bg-black/50 backdrop-blur-sm z-40 transition-opacity duration-300 ${isOpen ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'}`}
        onClick={onClose}
        aria-hidden="true"
      />

      {/* Slide-in Panel */}
      <aside
        ref={panelRef}
        className={`fixed top-0 left-0 h-full w-72 bg-surface-light dark:bg-surface-dark z-50 flex flex-col shadow-2xl transform transition-transform duration-300 ease-out ${isOpen ? 'translate-x-0' : '-translate-x-full'}`}
      >
        {/* Header */}
        <div className="h-16 flex items-center justify-between px-4 border-b border-zinc-100 dark:border-zinc-800">
          <div className="flex items-center overflow-hidden">
            {gymLogoUrl ? (
              <div className="h-10 max-w-[160px] flex items-center">
                <img
                  src={gymLogoUrl}
                  alt="Logo"
                  data-testid="mobile-sidebar-logo"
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
          <button
            onClick={onClose}
            className="p-1.5 rounded-md text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors"
            aria-label="Close menu"
          >
            <X size={22} />
          </button>
        </div>

        {/* Navigation */}
        <nav className="flex-1 overflow-y-auto py-4 px-3 space-y-1">
          {sidebarItems.map((item) => {
            const isActive = selectedItem === item.name || (item.dropdownItems.length > 0 && String(selectedItem).startsWith(item.name));
            const Icon = item.icon || Activity;

            return (
              <div key={item.name}>
                <button
                  className={`w-full group flex items-center justify-between px-3 py-3 text-sm font-medium rounded-lg transition-colors ${isActive
                    ? 'bg-primary/10 text-primary'
                    : 'text-zinc-600 dark:text-zinc-400 hover:bg-zinc-50 dark:hover:bg-zinc-800/50 hover:text-zinc-900 dark:hover:text-white'
                    }`}
                  onClick={() => handleItemClick(item.name)}
                >
                  <div className="flex items-center overflow-hidden">
                    <Icon className={`mr-3 h-5 w-5 shrink-0 ${isActive ? 'text-primary' : 'text-zinc-400 group-hover:text-primary transition-colors'}`} />
                    <span className="truncate">{item.label || item.name}</span>
                  </div>
                  {item.dropdownItems.length > 0 && (
                    openDropdown === item.name ? <ChevronDown size={16} className="shrink-0" /> : <ChevronRight size={16} className="shrink-0" />
                  )}
                </button>

                {/* Dropdown Items */}
                {openDropdown === item.name && item.dropdownItems.length > 0 && (
                  <div className="mt-1 ml-4 space-y-1 border-l-2 border-zinc-100 dark:border-zinc-800 pl-2">
                    {item.dropdownItems.map((dropdownItem) => {
                      const isDropdownActive = selectedItem === `${item.name} - ${dropdownItem}`;
                      return (
                        <button
                          key={dropdownItem}
                          className={`w-full flex items-center px-3 py-2.5 text-xs font-medium rounded-md transition-colors ${isDropdownActive
                            ? 'text-primary bg-primary/5'
                            : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-white hover:bg-zinc-50 dark:hover:bg-zinc-800/50'
                            }`}
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDropdownItemClick(item.name, dropdownItem);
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
        <div className="border-t border-zinc-200 dark:border-zinc-800 p-4 space-y-1">
          <button
            type="button"
            onClick={() => {
              clickedBUTTON('MyAccount');
              onClose();
            }}
            aria-label="My Account"
            className={`w-full group flex items-center px-3 py-3 text-sm font-medium rounded-lg transition-colors ${
              selectedPage === 'MyAccount'
                ? 'bg-primary/10 text-primary'
                : 'text-zinc-600 dark:text-zinc-400 hover:bg-zinc-50 dark:hover:bg-zinc-800/50 hover:text-zinc-900 dark:hover:text-white'
            }`}
          >
            <UserCircle className={`mr-3 h-5 w-5 transition-colors ${selectedPage === 'MyAccount' ? 'text-primary' : 'text-zinc-400 group-hover:text-primary'}`} />
            <span>My Account</span>
          </button>
          <button
            onClick={handleLogout}
            className="w-full group flex items-center px-3 py-3 text-sm font-medium rounded-lg text-zinc-600 dark:text-zinc-400 hover:bg-red-50 dark:hover:bg-red-900/10 hover:text-red-600 dark:hover:text-red-400 transition-colors"
          >
            <LogOut className="mr-3 h-5 w-5 text-zinc-400 group-hover:text-red-500 transition-colors" />
            <span>Log Out</span>
          </button>
        </div>
      </aside>
    </>
  );
}
