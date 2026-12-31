import React, { useState, useEffect, useMemo, lazy, Suspense } from 'react';
import { getAuthHeaders, handleUnauthorized, api, clearSettingsCache } from '@/lib/api';
import { Menu } from 'lucide-react';
import { useToast } from "@/context/ToastContext";
import useIsMobile from "./utils/useIsMobile";

const WebappSidebar = lazy(() => import("./webappSidebar"));
const MobileSidebar = lazy(() => import("./MobileSidebar"));
import WebappFooter from "./webappFooter";
import Dashboard from "./dashboard";
import Billing from "./Billing";
import TableComponent from "./table";

import BmiCalculator from './bmicalculator';
import StaffComponent from './staff';
import AdminSettings from './AdminSettings';
import PendingBalances from './PendingBalances';
import Analytics from './Analytics';
import AuditLogs from './AuditLogs';
import Invoices from './Invoices';
import Expenses from './Expenses';
import Khata from './Khata';
import Migration from './Migration';

import SearchResultsPage from './SearchResults';
import AccessBanner from './components/AccessBanner';
import Subscription from './Subscription';
import MyAccount from './MyAccount';

const VALID_PAGES = new Set([
  "Dashboard",
  "Billing",
  "Bmi",
  "Invoices",
  "Expenses",
  "Khata",
  "Migration",
  "AllMember",
  "Protein",
  "AllStaff",
  "Settings",
  "Pending",
  "Analytics",
  "AuditLogs",
  "Subscription",
  "MyAccount",
]);

export default function WebappMain() {
  const { isMobile, isLoading: isDeviceLoading } = useIsMobile();
  const [selectedPage, setSelectedPage] = useState(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const pageParam = params.get('page');
      return pageParam && VALID_PAGES.has(pageParam) ? pageParam : "Dashboard";
    }
    return "Dashboard";
  });
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false);
  const [highlightId, setHighlightId] = useState('');
  const [highlightInvoiceId, setHighlightInvoiceId] = useState('');
  const [gymmemberdata, Setgymmemberdata] = useState([]);
  const [proteinsdata, Setproteinsdata] = useState([]);
  const [currentUser, setCurrentUser] = useState(null);

  // Search State
  const [searchTerm, setSearchTerm] = useState('');
  const [searchResults, setSearchResults] = useState([]);
  const [activeSearchCategory, setActiveSearchCategory] = useState('');
  const [showDropdown, setShowDropdown] = useState(false);
  const [isSearching, setIsSearching] = useState(false);
  const [pageSearchFilter, setPageSearchFilter] = useState('');

  const { showToast } = useToast();

  useEffect(() => {
    const fetchMe = async (options = {}) => {
      try {
        const token = localStorage.getItem('eztracker_jwt_access_control_token');
        if (!token) return;
        const res = await api.get('/api/auth/me', options);
        if (res.ok) {
          setCurrentUser(res.data);
        }
      } catch (e) {
        console.error("Failed to fetch user in webappmain", e);
      }
    };
    const handleAccountUpdated = () => {
      fetchMe({ skipCache: true, cache: 'no-store' });
    };
    fetchMe();
    window.addEventListener('ezt-account-updated', handleAccountUpdated);
    return () => {
      window.removeEventListener('ezt-account-updated', handleAccountUpdated);
    };
  }, []);

  useEffect(() => {
    if (currentUser && currentUser.role !== 'OWNER' && (selectedPage === 'Subscription' || selectedPage === 'Migration')) {
      setSelectedPage('Dashboard');
    }
    if (currentUser?.role === 'STAFF') {
      const hiddenForStaff = ["AllMember", "Protein", "Khata", "Migration", "AllStaff", "Settings", "Pending", "Analytics", "AuditLogs", "Attendance", "Attendance data", "Add face", "Finance", "Invoices", "Expenses", "Subscription"];
      if (hiddenForStaff.includes(selectedPage)) {
        setSelectedPage("Dashboard");
      }
    }
  }, [currentUser, selectedPage]);

  // Keep URL query parameter in sync with selectedPage
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (selectedPage === "Dashboard") {
      params.delete('page');
    } else {
      params.set('page', selectedPage);
    }
    const newSearch = params.toString();
    const newUrl = window.location.pathname + (newSearch ? `?${newSearch}` : '');
    window.history.replaceState({}, '', newUrl);
  }, [selectedPage]);

  // On mount, check sessionStorage for invoice redirect
  useEffect(() => {
    const storedInvoiceId = sessionStorage.getItem('highlightInvoiceId');
    if (storedInvoiceId) {
      setHighlightInvoiceId(storedInvoiceId);
      sessionStorage.removeItem('highlightInvoiceId');
    }
  }, []);


  function handlenavbarClick(page) {
    setSelectedPage(page);
    setPageSearchFilter(''); // Clear filter on nav change
    setHighlightId('');       // Clear any blink highlight on manual nav
  }

  const fetchAllExpenses = async () => {
    let allData = [];
    let page = 1;
    const pageSize = 100;
    try {
      while (true) {
        const res = await fetch(`/api/expenses?page=${page}&page_size=${pageSize}`, {
          headers: getAuthHeaders()
        });
        if (!res.ok) break;
        const result = await res.json();
        const batch = Array.isArray(result) ? result : (result.data || []);
        if (batch.length === 0) break;
        allData = [...allData, ...batch];
        if (batch.length < pageSize) break;
        page++;
      }
    } catch (e) {
      console.error("Error fetching expenses", e);
    }
    return allData;
  };

  const fetchAllInvoices = async () => {
    let allData = [];
    let page = 1;
    const pageSize = 100;
    try {
      while (true) {
        const res = await fetch(`/api/invoices?page=${page}&page_size=${pageSize}`, {
          headers: getAuthHeaders()
        });
        if (!res.ok) break;
        const result = await res.json();
        const batch = Array.isArray(result) ? result : (result.data || []);
        if (batch.length === 0) break;
        allData = [...allData, ...batch];
        if (batch.length < pageSize) break;
        page++;
      }
    } catch (e) {
      console.error("Error fetching invoices", e);
    }
    return allData;
  };

  const handleGlobalSearch = async (category) => {
    if (!searchTerm.trim()) return;

    setActiveSearchCategory(category);
    setIsSearching(true);
    setShowDropdown(false);

    let results = [];
    const lowerTerm = searchTerm.toLowerCase();

    try {
      if (category === 'Member') {
        // Server-side search for members
        const res = await fetch(`/api/members/?page=1&page_size=30&search=${encodeURIComponent(searchTerm)}`, { headers: getAuthHeaders() });
        const result = await res.json();
        results = result.data || [];
      } else if (category === 'Protein') {
        // Server-side search for proteins
        const res = await fetch(`/api/proteins/?page=1&page_size=30&search=${encodeURIComponent(searchTerm)}`, { headers: getAuthHeaders() });
        const result = await res.json();
        results = result.data || [];
      } else if (category === 'Expense') {
        const data = await fetchAllExpenses();
        results = data.filter(e => e.description?.toLowerCase().includes(lowerTerm));
      } else if (category === 'Invoice') {
        const data = await fetchAllInvoices();
        results = data.filter(i => i.customerName?.toLowerCase().includes(lowerTerm));
      }

      if (results.length > 0) {
        setSearchResults(results);
        setSelectedPage('SearchResults');
      } else {
        showToast(`No ${category} records found for "${searchTerm}"`, 'info');
      }
    } catch (err) {
      showToast('Search failed', 'error');
    } finally {
      setIsSearching(false);
    }
  };

  const handleSearchResultRedirect = (item, category) => {
    let filterVal = '';
    let targetPage = '';

    if (category === 'Member') {
      filterVal = item.Name;
      targetPage = 'AllMember';
    } else if (category === 'Protein') {
      filterVal = item.ProductName;
      targetPage = 'Protein';
    } else if (category === 'Expense') {
      filterVal = item.description;
      targetPage = 'Expenses';
    } else if (category === 'Invoice') {
      filterVal = item.customerName; // Invoices search by customer name usually
      targetPage = 'Invoices';
    }

    setPageSearchFilter(filterVal);
    setSelectedPage(targetPage);
  };

  useEffect(() => {
    // Initial page-1 fetch for members (server-side paginated)
    const fetchMembers = async () => {
      try {
        const jwtToken = localStorage.getItem('eztracker_jwt_access_control_token');

        if (!jwtToken) {
          await handleUnauthorized();
          return;
        }

        // Use api.get() so credentials, backend URL, and CSRF are all handled correctly
        const result = await api.get('/api/members/?page=1&page_size=30');

        if (result.status === 401) {
          await handleUnauthorized();
          return;
        }

        // INIT-FIX-01: Treat non-ok as empty data — new gyms have no members.
        if (!result.ok) {
          console.warn(`Members initial fetch returned ${result.status} — treating as empty.`);
          return;
        }

        // Store the full paginated response — empty list (total:0) is valid
        Setgymmemberdata(result.data);
      } catch (err) {
        // Only log network-level failures (offline, DNS) — don't toast on init
        console.error('Members fetch error:', err.message);
      }
    };

    fetchMembers();
  }, []);

  useEffect(() => {
    // Initial page-1 fetch for proteins (server-side paginated)
    const fetchProteins = async () => {
      try {
        const jwtToken = localStorage.getItem('eztracker_jwt_access_control_token');

        if (!jwtToken) {
          await handleUnauthorized();
          return;
        }

        // Use api.get() so credentials, backend URL, and CSRF are all handled correctly
        const result = await api.get('/api/proteins/?page=1&page_size=30');

        if (result.status === 401) {
          await handleUnauthorized();
          return;
        }

        // INIT-FIX-01: Treat non-ok as empty data — new gyms have no proteins.
        if (!result.ok) {
          console.warn(`Proteins initial fetch returned ${result.status} — treating as empty.`);
          return;
        }

        // Empty list (total:0) is valid — no toast needed
        Setproteinsdata(result.data);
      } catch (err) {
        // Only log network-level failures — don't toast on init
        console.error('Proteins fetch error:', err.message);
      }
    };

    fetchProteins();
  }, []);

  const memberscol = [
    'Name',
    'MembershipReceiptnumber',
    'Gender',
    'Age',
    'height',
    'weight',
    'DateOfJoining',
    'DateOfReJoin',
    'Billtype',
    'PlanPeriod',
    'PlanType',
    'LastPaymentDate',
    'NextDuedate',
    'LastPaymentAmount',
    'RenewalReceiptNumber',
    'computed_status',
    'MembershipExpiryDate',

    'Aadhaar',
    'Address',
    'Mobile',
    'Whatsapp',
    'Remark',
  ]
  const proteins = [
    "Year",
    "Month",
    "Brand",
    "ProductName",
    "Flavour",
    "Weight",
    "Quantity",
    "MRPPrice",
    "LandingPrice",
    "SellingPrice",
    "TotalPrice",
    "ProfitAmount",
    "ExpiryDate",
    "Remark",
  ];


  const refreshSupplementsAndKhataCache = async () => {
    clearSettingsCache();
    Setproteinsdata([]);
    try {
      const result = await api.get('/api/proteins/?page=1&page_size=30');
      if (result.ok) {
        Setproteinsdata(result.data);
      }
    } catch (err) {
      console.error('Proteins refresh error:', err.message);
    }
  };

  const handleUpdateData = (updatedData) => {
    Setgymmemberdata(updatedData);
  };
  const handleproteinsData = (updatedData) => {
    Setproteinsdata(updatedData);
  };

  return (
    <div className="flex h-screen overflow-hidden font-body antialiased bg-background-light dark:bg-background-dark text-zinc-800 dark:text-zinc-200 transition-colors duration-200 selection:bg-primary selection:text-white">
      {/* Desktop Sidebar — only loaded on desktop */}
      {!isMobile && !isDeviceLoading && (
        <Suspense fallback={<div className="w-64 flex-shrink-0 bg-surface-light dark:bg-surface-dark" />}>
          <WebappSidebar selectedPage={selectedPage} clickedBUTTON={handlenavbarClick} />
        </Suspense>
      )}

      {/* Mobile Sidebar — only loaded on mobile */}
      {isMobile && !isDeviceLoading && (
        <Suspense fallback={null}>
          <MobileSidebar
            isOpen={isMobileSidebarOpen}
            onClose={() => setIsMobileSidebarOpen(false)}
            selectedPage={selectedPage}
            clickedBUTTON={handlenavbarClick}
          />
        </Suspense>
      )}

      <main className="flex-1 flex flex-col relative overflow-hidden">
        {/* Header from theme */}
        <header className="h-16 flex items-center justify-between px-4 md:px-8 bg-surface-light/80 dark:bg-surface-dark/80 backdrop-blur border-b border-zinc-200 dark:border-zinc-800 sticky top-0 z-10">
          <div className="flex items-center gap-3">
            {/* Hamburger – mobile only */}
            {isMobile && (
              <button
                className="p-1.5 rounded-md text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors"
                onClick={() => setIsMobileSidebarOpen(true)}
                aria-label="Open menu"
              >
                <Menu size={22} />
              </button>
            )}
            {/* Breadcrumb – hidden on mobile to save space */}
            <div className="hidden md:flex items-center text-sm text-zinc-500 dark:text-zinc-400">
              <span className="hover:text-primary cursor-pointer transition-colors" onClick={() => setSelectedPage('Dashboard')}>Home</span>
              <span className="material-symbols-outlined text-[10px] mx-2">chevron_right</span>
              <span className="font-semibold text-zinc-900 dark:text-white">{selectedPage}</span>
            </div>
          </div>
          <div className="flex items-center space-x-6">
            <div className="relative w-96 group hidden md:block">
              <span className="material-symbols-outlined absolute left-3 top-1/2 transform -translate-y-1/2 text-zinc-400 group-focus-within:text-primary transition-colors">search</span>
              <input
                className="w-full bg-zinc-100 dark:bg-zinc-900 border-none rounded-full py-2 pl-10 pr-4 text-sm focus:ring-2 focus:ring-primary text-zinc-800 dark:text-zinc-200 placeholder-zinc-400 dark:placeholder-zinc-500 shadow-inner transition-all outline-none"
                placeholder="Search..."
                type="text"
                value={searchTerm}
                onChange={(e) => {
                  setSearchTerm(e.target.value);
                  setShowDropdown(true);
                }}
                onFocus={() => setShowDropdown(true)}
                onBlur={() => setTimeout(() => setShowDropdown(false), 200)}
              />

              {showDropdown && searchTerm && (
                <div className="absolute top-full mt-2 w-full bg-white dark:bg-zinc-900 rounded-xl shadow-xl border border-zinc-200 dark:border-zinc-800 overflow-hidden z-50 animate-in fade-in zoom-in-95 duration-200">
                  {(currentUser?.role === 'STAFF' ? ['Member'] : ['Member', 'Protein', 'Invoice', 'Expense']).map((cat) => (
                    <div
                      key={cat}
                      className="px-4 py-3 hover:bg-zinc-50 dark:hover:bg-zinc-800 cursor-pointer flex items-center gap-2 text-sm text-zinc-700 dark:text-zinc-300 transition-colors"
                      onClick={() => handleGlobalSearch(cat)}
                    >
                      <span className="text-primary font-medium">Search {cat} for:</span>
                      <span className="font-bold italic">"{searchTerm}"</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className="flex items-center cursor-pointer">
              <div className="text-right mr-3 hidden md:block">
                <p className="text-sm font-semibold text-zinc-900 dark:text-white">
                  {currentUser?.role === 'STAFF' ? (currentUser.fullName || currentUser.username) : 'Admin'}
                </p>
              </div>
              <div className="h-9 w-9 rounded-full bg-gradient-to-tr from-[#16a34a] to-primary p-[2px]">
                <div className="h-full w-full rounded-full border-2 border-white dark:border-zinc-800 bg-zinc-200 overflow-hidden flex items-center justify-center">
                  {currentUser?.role === 'STAFF' && currentUser?.photoUrl ? (
                    <img src={currentUser.photoUrl} alt="avatar" className="h-full w-full object-cover" />
                  ) : (
                    /* Placeholder for user image */
                    null
                  )}
                </div>
              </div>
              <span className="material-symbols-outlined text-zinc-400 ml-1">expand_more</span>
            </div>
          </div>
        </header>

        <div className="flex-1 overflow-y-auto p-4 stitch-scrollbar">
          <AccessBanner onSubscribe={currentUser?.role === 'OWNER' ? () => setSelectedPage('Subscription') : undefined} />
          {isSearching && (
            <div className="flex justify-center items-center h-64">
              <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
            </div>
          )}

          {!isSearching && selectedPage === "Dashboard" && <Dashboard />}

          {!isSearching && selectedPage === "SearchResults" && (
            <SearchResultsPage
              results={searchResults}
              category={activeSearchCategory}
              onRedirect={handleSearchResultRedirect}
              onBack={() => setSelectedPage('Dashboard')}
            />
          )}

          {selectedPage === "Billing" && <Billing />}
          {selectedPage === "Bmi" && <BmiCalculator />}
          {selectedPage === "Invoices" && currentUser?.role !== 'STAFF' && <Invoices
            initialFilter={pageSearchFilter}
            highlightInvoiceId={highlightInvoiceId}
            onHighlightClear={() => setHighlightInvoiceId('')}
            onNavigate={(page, filterVal, memberId) => {
              setPageSearchFilter(filterVal);
              setHighlightId(memberId || '');  // UUID for exact row blink
              setSelectedPage(page);
            }}
          />}
          {selectedPage === "Expenses" && currentUser?.role !== 'STAFF' && <Expenses initialFilter={pageSearchFilter} />}
          {selectedPage === "Khata" && currentUser?.role !== 'STAFF' && <Khata
            onOpenBill={(invoiceId) => {
              setPageSearchFilter('');
              setHighlightInvoiceId(invoiceId);
              setSelectedPage('Invoices');
            }}
          />}
          {selectedPage === "Migration" && currentUser?.role === 'OWNER' && (
            <Migration
              onNavigate={handlenavbarClick}
              onDataChanged={refreshSupplementsAndKhataCache}
            />
          )}
          {selectedPage === "AllMember" && <TableComponent initialFilter={pageSearchFilter} highlightId={highlightId} gymmemberdata={gymmemberdata} allColumns={memberscol} onUpdateData={handleUpdateData} dataType="member" onNavigate={handlenavbarClick} />}

          {selectedPage === "Protein" && <TableComponent initialFilter={pageSearchFilter} highlightId={highlightId} gymmemberdata={proteinsdata} allColumns={proteins} dataType="protein" onUpdateData={handleproteinsData} />}
          {selectedPage === "AllStaff" && <StaffComponent onNavigate={handlenavbarClick} />}
          {selectedPage === "Settings" && <AdminSettings />}
          {selectedPage === "Pending" && <PendingBalances />}
          {selectedPage === "Analytics" && <Analytics />}
          {selectedPage === "AuditLogs" && <AuditLogs />}
          {selectedPage === "Subscription" && currentUser?.role === 'OWNER' && <Subscription />}
          {selectedPage === "MyAccount" && <MyAccount />}
        </div>
      </main>
    </div>
  );
}