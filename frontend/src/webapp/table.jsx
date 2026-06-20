import React, { useState, useMemo, useEffect, useRef, useContext, useCallback } from 'react'
import { useReactTable, getCoreRowModel, getFilteredRowModel, getSortedRowModel, createColumnHelper, } from '@tanstack/react-table';
import { rankItem } from '@tanstack/match-sorter-utils'
import { Edit2, Save, X, Trash2, Search, Plus, Filter, RefreshCcw, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, Camera } from 'lucide-react';
import { useToast } from "@/context/ToastContext";
import { api } from '@/lib/api';

import ImportDataModal from './components/ImportDataModal';
import AddMemberModal from './components/AddMemberModal';
import AddProteinModal from './components/AddProteinModal';
import ConfirmModal from './components/ConfirmModal';
import useIsMobile from './utils/useIsMobile';

// ── Image cache to avoid re-fetching signed URLs every render ─────────────
const _imgCache = new Map();
function getCachedImage(url) {
  if (!url) return null;
  return url; // signed URLs already come from the backend; browser cache handles the rest
}

// ── Reusable avatar component ────────────────────────────────────────────────
function Avatar({ src, name, size = 40, className = '', roundedClass = 'rounded-xl' }) {
  const [failed, setFailed] = useState(false);
  const initials = (name || '?').split(' ').map(w => w[0]).join('').slice(0, 2).toUpperCase();

  if (src && !failed) {
    return (
      <img
        src={src}
        alt={name || 'Image'}
        onError={() => setFailed(true)}
        className={`${roundedClass} object-cover flex-shrink-0 ${className}`}
        style={{ width: size, height: size }}
        loading="lazy"
      />
    );
  }

  return (
    <div
      className={`${roundedClass} bg-gradient-to-br from-primary/20 to-teal-500/20 flex items-center justify-center flex-shrink-0 ${className}`}
      style={{ width: size, height: size }}
    >
      <span className="text-xs font-bold text-primary select-none" style={{ fontSize: size * 0.32 }}>{initials}</span>
    </div>
  );
}

function IndeterminateCheckbox({
  indeterminate,
  className = '',
  ...rest
}) {
  const ref = React.useRef(null)

  React.useEffect(() => {
    if (typeof indeterminate === 'boolean') {
      ref.current.indeterminate = !rest.checked && indeterminate
    }
  }, [ref, indeterminate, rest.checked])

  return (
    <input
      type="checkbox"
      ref={ref}
      className={className + ' rounded border-zinc-300 text-primary focus:ring-primary w-4 h-4 cursor-pointer'}
      {...rest}
    />
  )
}

export default function TableComponent({ gymmemberdata, allColumns, onUpdateData, dataType, initialFilter = '', highlightId = '' }) {
  const { showToast } = useToast();
  const { isMobile, isLoading } = useIsMobile();
  const effectiveViewMode = 'card';

  const [data, setData] = useState(gymmemberdata?.data || gymmemberdata || [])
  const [globalFilter, setGlobalFilter] = useState(initialFilter)
  const [rowSelection, setRowSelection] = useState({})
  const [isImportModalOpen, setIsImportModalOpen] = useState(false)
  const [showloading, setshowloading] = useState(false)
  const [columnFilters, setColumnFilters] = useState([])
  const [isFilterOpen, setIsFilterOpen] = useState(false)
  const [isSearchDropdownOpen, setIsSearchDropdownOpen] = useState(false)

  const memberSearchFields = useMemo(() => [
    { id: 'Name', label: 'Name' },
    { id: 'Mobile', label: 'Phone Number' },
    { id: 'Whatsapp', label: 'WhatsApp' },
    { id: 'Address', label: 'Address' },
    { id: 'Aadhaar', label: 'Aadhaar' },
    { id: 'Remark', label: 'Remark' }
  ], []);

  const proteinSearchFields = useMemo(() => [
    { id: 'ProductName', label: 'Product Name' },
    { id: 'Brand', label: 'Brand' },
    { id: 'Flavour', label: 'Flavour' },
    { id: 'Remark', label: 'Remark' }
  ], []);

  const uniquePlanTypes = useMemo(() => {
    return Array.from(new Set(data.map(item => item.PlanType).filter(Boolean))).sort();
  }, [data]);

  const uniquePlanPeriods = useMemo(() => {
    return Array.from(new Set(data.map(item => item.PlanPeriod).filter(Boolean))).sort();
  }, [data]);

  const uniqueYears = useMemo(() => {
    return Array.from(new Set(data.map(item => item.Year).filter(Boolean))).map(String).sort();
  }, [data]);

  const uniqueMonths = useMemo(() => {
    return Array.from(new Set(data.map(item => item.Month).filter(Boolean))).sort();
  }, [data]);

  const uniqueBrands = useMemo(() => {
    return Array.from(new Set(data.map(item => item.Brand).filter(Boolean))).sort();
  }, [data]);

  const uniqueWeights = useMemo(() => {
    return Array.from(new Set(data.map(item => item.Weight).filter(Boolean))).sort();
  }, [data]);
  const [isAddMemberModalOpen, setIsAddMemberModalOpen] = useState(false)
  const [isAddProteinModalOpen, setIsAddProteinModalOpen] = useState(false)
  const [confirmModal, setConfirmModal] = useState({ isOpen: false, action: null, title: '', message: '' })

  // Server-side pagination state
  const [currentPage, setCurrentPage] = useState(1)
  const [totalPages, setTotalPages] = useState(gymmemberdata?.totalPages || 1)
  const [totalRecords, setTotalRecords] = useState(gymmemberdata?.total || 0)
  const [serverPageSize, setServerPageSize] = useState(gymmemberdata?.pageSize || 30)
  const [searchQuery, setSearchQuery] = useState(initialFilter)
  const searchTimerRef = useRef(null)

  const [editingId, setEditingId] = useState(null)
  const [editedMember, setEditedMember] = useState(null)
  const [blinkingId, setBlinkingId] = useState('')
  const [selectedCardId, setSelectedCardId] = useState(null);
  const blinkRowRef = useRef(null)

  const selectedCard = useMemo(() => {
    return selectedCardId ? data.find(item => (item._id || item.id) === selectedCardId) : null;
  }, [selectedCardId, data]);

  const [detailedCard, setDetailedCard] = useState(null);

  useEffect(() => {
    if (!selectedCardId) {
      setDetailedCard(null);
      return;
    }

    const basicCard = data.find(item => (item._id || item.id) === selectedCardId);
    setDetailedCard(basicCard);

    const fetchFullDetails = async () => {
      try {
        const endpoint = dataType === 'member'
          ? `/api/members/${selectedCardId}`
          : `/api/proteins/${selectedCardId}`;
        const res = await api.get(endpoint);
        if (res.ok) {
          setDetailedCard(res.data);
        }
      } catch (err) {
        console.error("Error fetching full details:", err);
      }
    };
    fetchFullDetails();
  }, [selectedCardId, data, dataType]);

  // Trigger blink when highlightId changes (UUID = exact single row)
  useEffect(() => {
    if (!highlightId) return;
    setBlinkingId(highlightId);
    // Auto scroll after a short delay to let the table render
    const scrollTimer = setTimeout(() => {
      if (blinkRowRef.current) {
        blinkRowRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }, 80);
    // Clear blink after 3 cycles × 600ms = 1800ms
    const clearTimer = setTimeout(() => setBlinkingId(''), 1900);
    return () => { clearTimeout(scrollTimer); clearTimeout(clearTimer); };
  }, [highlightId]);

  const columnHelper = createColumnHelper()
  const columns = useMemo(() => [
    {
      id: 'select',
      header: ({ table }) => (
        <div className="px-1">
          <IndeterminateCheckbox
            {...{
              checked: table.getIsAllRowsSelected(),
              indeterminate: table.getIsSomeRowsSelected(),
              onChange: table.getToggleAllRowsSelectedHandler(),
            }}
          />
        </div>
      ),
      cell: ({ row }) => (
        <div className="px-1">
          <IndeterminateCheckbox
            {...{
              checked: row.getIsSelected(),
              disabled: !row.getCanSelect(),
              indeterminate: row.getCanSelect() && row.getIsSelected() ? false : undefined, // Row checkbox usually isn't indeterminate
              onChange: row.getToggleSelectedHandler(),
            }}
          />
        </div>
      ),
    },
    ...allColumns.map(col =>
      columnHelper.accessor(col, {
        header: col === 'Weight' ? 'Weight (kg)' : col,
        cell: info => {
          const val = info.getValue();
          if (col === 'Weight' && val) {
            return /^\d+(\.\d+)?$/.test(String(val)) ? `${val} kg` : val;
          }
          return val;
        },
      })
    )], [])

  // Trigger a server refetch when the status filter is switched to/from "Archived"
  // or when low quantity/expiry filters are changed.
  const serverFilters = useMemo(() => {
    const statusFilterId = dataType === 'member' ? 'computed_status' : 'status';
    const statusVal = columnFilters.find(f => f.id === statusFilterId)?.value || 'All';
    const qtyVal = columnFilters.find(f => f.id === 'qty_limit')?.value || 'All';
    const expiryVal = columnFilters.find(f => f.id === 'expiry_limit')?.value || 'All';
    return { statusVal, qtyVal, expiryVal };
  }, [columnFilters, dataType]);

  const prevServerFiltersRef = useRef(serverFilters);

  useEffect(() => {
    const prev = prevServerFiltersRef.current;
    prevServerFiltersRef.current = serverFilters;

    const statusChanged = serverFilters.statusVal !== prev.statusVal;
    const qtyChanged = serverFilters.qtyVal !== prev.qtyVal;
    const expiryChanged = serverFilters.expiryVal !== prev.expiryVal;

    const shouldRefetch = 
      (statusChanged && (serverFilters.statusVal === 'Archived' || prev.statusVal === 'Archived')) ||
      qtyChanged ||
      expiryChanged;

    if (shouldRefetch) {
      setCurrentPage(1);
      fetchDATA(1, searchQuery);
    }
  }, [serverFilters, searchQuery]);

  async function fetchDATA(page = currentPage, search = searchQuery, pageSizeOverride = null) {
    const pageNum = (typeof page === 'number' || (typeof page === 'string' && !isNaN(Number(page)))) ? Number(page) : currentPage;
    const searchVal = typeof search === 'string' ? search : searchQuery;
    setshowloading(true)
    try {
      const jwtToken = localStorage.getItem('eztracker_jwt_access_control_token');
      const baseUrl = dataType === 'member'
        ? `/api/members`
        : `/api/proteins`;

      const params = new URLSearchParams();
      if (searchVal) params.set('search', searchVal);
      params.set('page', pageNum.toString());
      params.set('page_size', (pageSizeOverride || serverPageSize).toString());

      // Pass query parameters to backend dynamically
      const statusFilterId = dataType === 'member' ? 'computed_status' : 'status';
      const statusVal = columnFilters.find(f => f.id === statusFilterId)?.value;
      if (statusVal === 'Archived') {
        params.set('show_deleted', 'true');
      }

      const qtyVal = columnFilters.find(f => f.id === 'qty_limit')?.value;
      if (qtyVal === '5 or less') {
        params.set('qty_five_or_less', 'true');
      }

      const expiryVal = columnFilters.find(f => f.id === 'expiry_limit')?.value;
      if (expiryVal === 'Expiring in 2 months') {
        params.set('expiring_soon', 'true');
      }

      const response = await fetch(`${baseUrl}?${params}`, {
        headers: {
          'Content-Type': 'application/json',
        },
      });

      // INIT-FIX-01: 5xx on members/proteins almost always means the gym is new and
      // GymSettings haven't been written yet (race condition on first login).
      // Treat as empty state — the user will see an empty table, not an error toast.
      // Only surface auth errors (401) and true network failures (caught below).
      if (response.status === 401) {
        showToast('Session expired. Please log in again.', 'error');
        setshowloading(false);
        return;
      }
      if (!response.ok) {
        console.warn(`${dataType} fetch returned ${response.status} — showing empty state.`);
        setData([]);
        setshowloading(false);
        return;
      }

      const result = await response.json();
      // Handle paginated response { data, total, page, pageSize, totalPages }
      // An empty result (total: 0) is valid — no error toast needed
      if (result.data && result.totalPages !== undefined) {
        setData(result.data);
        setCurrentPage(result.page);
        setTotalPages(result.totalPages);
        setTotalRecords(result.total);
        setServerPageSize(result.pageSize);
      } else {
        // Backward compat: plain array response
        setData(Array.isArray(result) ? result : []);
      }
    } catch (err) {
      // Only fires on true network errors (offline, DNS failure) — not on empty data
      console.error(`${dataType} fetch network error:`, err.message);
    }
    setshowloading(false)
  }

  // Debounced server-side search
  function handleSearchChange(value) {
    setGlobalFilter(value);
    setSearchQuery(value);
    if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
    searchTimerRef.current = setTimeout(() => {
      setCurrentPage(1);
      fetchDATA(1, value);
    }, 400);
  }

  // Page navigation helpers
  function goToPage(page) {
    if (page < 1 || page > totalPages) return;
    setCurrentPage(page);
    fetchDATA(page, searchQuery);
  }


  const table = useReactTable({
    data,
    columns,
    state: {
      globalFilter,
      rowSelection,
      columnFilters,
    },
    manualPagination: true, // Server-side pagination
    pageCount: totalPages,
    enableRowSelection: true,
    onRowSelectionChange: setRowSelection,
    onGlobalFilterChange: setGlobalFilter,
    onColumnFiltersChange: setColumnFilters,
    globalFilterFn: fuzzyFilter,
    getCoreRowModel: getCoreRowModel(),
    getFilteredRowModel: getFilteredRowModel(),
    getSortedRowModel: getSortedRowModel(),
  })

  function fuzzyFilter(row, columnId, value, addMeta) {
    const itemRank = rankItem(row.getValue(columnId), value)
    addMeta({
      itemRank,
    })
    return itemRank.passed
  }



  function handleEdit(member) {
    setEditingId(member._id)
    setEditedMember({ ...member })
  }

  function handleAddNew() {
    if (dataType === 'member') {
      setIsAddMemberModalOpen(true);
    } else if (dataType === 'protein') {
      setIsAddProteinModalOpen(true);
    }
  }

  async function handleSave() {
    if (editedMember) {
      try {
        const jwtToken = localStorage.getItem('eztracker_jwt_access_control_token');

        const isNew = editedMember._id.toString().startsWith('TEMP_');
        const url = isNew
          ? (dataType === 'member' ? '/api/members' : '/api/proteins')
          : (dataType === 'member' ? `/api/members/${editedMember._id}` : `/api/proteins/${editedMember._id}`);

        // Remove temp _id if creating new
        const bodyData = { ...editedMember };
        if (isNew) delete bodyData._id;

        const response = isNew
          ? await api.post(url, bodyData)
          : await api.put(url, bodyData);

        if (!response.ok) {
          throw new Error(api.extractErrorMessage(response.data, 'Failed to update data'));
        }

        const resultData = response.data;
        // If it was new, we need to replace the temp row with the real one from server
        const updatedItems = data.map(item => item._id === editedMember._id ?
          (isNew ? (Array.isArray(resultData) ? resultData[0] : resultData) : resultData)
          : item);

        // If the API returns the created object differently (e.g. inside an array or wrapper), adjust above.
        // Assuming standard return of the object.

        setData(updatedItems);
        onUpdateData(updatedItems);
        setEditingId(null);
        setEditedMember(null);
        showToast('Data updated successfully', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    }
  }

  function handleCancel() {
    if (editingId && editingId.toString().startsWith('TEMP_')) {
      // If cancelling a new row creation, remove it
      setData(data.filter(item => item._id !== editingId));
    }
    setEditingId(null)
    setEditedMember(null)
  }

  function handleChange(e) {
    if (editedMember) {
      setEditedMember({
        ...editedMember,
        [e.target.name]: e.target.value
      })
    }
  }

  async function handleBulkDelete() {
    const selectedIds = Object.keys(rowSelection).map(index => data[parseInt(index)]?._id).filter(id => id);

    if (selectedIds.length === 0) return;

    setConfirmModal({
      isOpen: true,
      title: 'Bulk Delete Data',
      message: `Are you sure you want to delete ${selectedIds.length} items? This action cannot be undone.`,
      action: async () => {
        try {
          const jwtToken = localStorage.getItem('eztracker_jwt_access_control_token');
          const url = dataType === 'member'
            ? `/api/members/bulk-delete`
            : `/api/proteins/bulk-delete`;

          const response = await api.post(url, { ids: selectedIds });

          if (!response.ok) throw new Error(api.extractErrorMessage(response.data, "Failed to delete items"));

          const result = response.data;
          showToast(`Successfully deleted ${result.count} items`, 'success');
          setRowSelection({});
          // Re-fetch current page to sync totals
          fetchDATA(currentPage, searchQuery);

        } catch (err) {
          showToast(err.message, 'error');
        }
      }
    });
  }

  async function handleDelete(_id) {
    setConfirmModal({
      isOpen: true,
      title: `Delete ${dataType === 'member' ? 'Member' : 'Item'}`,
      message: 'Are you sure you want to delete this row? This action is permanent.',
      action: async () => {
        try {
          const jwtToken = localStorage.getItem('eztracker_jwt_access_control_token')
          const url = dataType === 'member'
            ? `/api/members/${_id}`
            : `/api/proteins/${_id}`

          const response = await api.delete(url);

          if (!response.ok) {
            throw new Error(api.extractErrorMessage(response.data, 'Failed to delete data'));
          }

          showToast(`${dataType} deleted successfully`, 'success');
          // Re-fetch current page to sync totals
          fetchDATA(currentPage, searchQuery);
        } catch (err) {
          showToast(err.message, 'error')
        }
      }
    });
  }

  function clearAllFilters() {
    setGlobalFilter('')
    setSearchQuery('')
    setCurrentPage(1)
    fetchDATA(1, '')
  }

  // Image upload handler for the detail modal
  const handleImageUpload = useCallback(async (itemId, file) => {
    if (!file) return;
    const endpoint = dataType === 'member'
      ? `/api/members/${itemId}/image`
      : `/api/proteins/${itemId}/image`;

    try {
      const res = await api.uploadFile(endpoint, file);
      if (res.ok) {
        const result = res.data;
        showToast('Image uploaded successfully', 'success');
        // Update the local data to reflect the new image
        setData(prev => prev.map(item => {
          if ((item._id || item.id) === itemId) {
            return { ...item, imageUrl: result.imageUrl, hasImage: true };
          }
          return item;
        }));
      } else {
        const err = res.data;
        showToast(err?.detail || 'Failed to upload image', 'error');
      }
    } catch (err) {
      showToast('Image upload failed', 'error');
    }
  }, [dataType, showToast]);

  const handleImageDelete = useCallback(async (itemId) => {
    const endpoint = dataType === 'member'
      ? `/api/members/${itemId}/image`
      : `/api/proteins/${itemId}/image`;

    try {
      const res = await api.delete(endpoint);
      if (res.status === 204 || res.ok) {
        showToast('Image deleted successfully', 'success');
        // Update the local data to reflect that there is no image
        setData(prev => prev.map(item => {
          if ((item._id || item.id) === itemId) {
            return { ...item, imageUrl: null, hasImage: false };
          }
          return item;
        }));
      } else {
        const err = res.data;
        showToast(err?.detail || 'Failed to delete image', 'error');
      }
    } catch (err) {
      showToast('Image deletion failed', 'error');
    }
  }, [dataType, showToast]);

  const imageInputRef = useRef(null);

  const COLUMN_CONSTRAINTS = {
    Name: { maxLength: 50, pattern: "^[A-Za-z\\s]{2,50}$", title: "Name must be 2-50 letters" },
    customerName: { maxLength: 50, pattern: "^[A-Za-z\\s]{2,50}$", title: "Name must be 2-50 letters" },
    ProductName: { maxLength: 60, pattern: "^[A-Za-z0-9\\s\\.\\-\\(\\)]+$", title: "Alphanumeric and standard marks only" },
    Brand: { maxLength: 50, pattern: "^[A-Za-z0-9\\s\\.\\-\\(\\)]+$", title: "Alphanumeric and standard marks only" },
    Flavour: { maxLength: 40, pattern: "^[A-Za-z0-9\\s\\.\\-\\(\\)]+$", title: "Alphanumeric and standard marks only" },
    Weight: { maxLength: 15, pattern: "^[0-9]+(\\.[0-9]+)?$", title: "Weight must be a positive number (in kg)" },
    Mobile: { maxLength: 10, pattern: "[0-9]{10}", title: "Must be exactly 10 digits" },
    Whatsapp: { maxLength: 10, pattern: "[0-9]{10}", title: "Must be exactly 10 digits" },
    customerWhatsapp: { maxLength: 10, pattern: "[0-9]{10}", title: "Must be exactly 10 digits" },
    Aadhaar: { maxLength: 12, pattern: "[0-9]{12}", title: "Must be exactly 12 digits" },
    Age: { maxLength: 3, pattern: "[0-9]{1,3}", min: 1, max: 120, type: "number" },
    height: { maxLength: 4, pattern: "^[0-9](\\.[0-9]{1,2})?$", title: "Must be numeric (e.g. 5.8)" },
    weight: { maxLength: 5, min: 1, max: 500, type: "number" },
    Quantity: { maxLength: 5, min: 1, type: "number" },
    MRPPrice: { maxLength: 10, min: 0, type: "number" },
    LandingPrice: { maxLength: 10, min: 0, type: "number" },
    SellingPrice: { maxLength: 10, min: 0, type: "number" },
    LastPaymentAmount: { maxLength: 10, min: 0, type: "number" },
    paidAmount: { maxLength: 10, min: 0, type: "number" },
    discount: { maxLength: 10, min: 0, type: "number" },
    admissionPrice: { maxLength: 8, min: 0, type: "number" },
    extraAmount: { maxLength: 8, min: 0, type: "number" },
    extraDays: { maxLength: 4, type: "number" },
    Address: { maxLength: 150 },
    remarks: { maxLength: 200 },
    Remark: { maxLength: 200 },
    notes: { maxLength: 200 },
    reference: { maxLength: 50 }
  };

  const CardDetailsModal = () => {
    if (!selectedCard) return null;
    const activeCard = (detailedCard && (detailedCard._id || detailedCard.id) === selectedCardId) ? detailedCard : selectedCard;
    const cardImageUrl = activeCard.imageUrl;
    const cardName = activeCard.Name || activeCard.ProductName || 'Details';
    const cardId = activeCard._id || activeCard.id;
    const isEditing = editingId === cardId;

    const handleSubmitLocal = (e) => {
      e.preventDefault();
      handleSave();
    };

    return (
      <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm" onClick={() => { if (!isEditing) setSelectedCardId(null); }}>
        <form onSubmit={handleSubmitLocal} className="bg-white dark:bg-zinc-900 rounded-xl w-full max-w-[95%] md:max-w-[80%] h-[90vh] max-h-[90vh] overflow-hidden flex flex-col shadow-2xl" onClick={e => e.stopPropagation()}>
          <div className="flex justify-between items-center p-4 border-b border-zinc-200 dark:border-zinc-800">
            <div className="flex items-center gap-3">
              <Avatar src={cardImageUrl} name={cardName} size={44} />
              <h3 className="text-lg font-semibold text-zinc-900 dark:text-zinc-100">
                {cardName}
              </h3>
            </div>
            <button type="button" onClick={() => { if (isEditing) handleCancel(); setSelectedCardId(null); }} className="text-zinc-500 hover:text-rose-500 transition-colors">
              <X size={20} />
            </button>
          </div>

          <div className="p-6 overflow-y-auto stitch-scrollbar flex-1 flex flex-col lg:flex-row gap-6">
            {/* Details Fields Grid */}
            <div className="flex-grow grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4 auto-rows-max">
              {allColumns.map(col => {
                const isReadOnlyField = ['_id', 'id', 'computed_status', 'days_until_expiry', 'is_expired', 'is_admission_expired', 'MembershipStatus', 'createdAt', 'updatedAt'].includes(col);
                const constraints = COLUMN_CONSTRAINTS[col] || {};

                return (
                  <div key={col} className="flex flex-col border-b border-zinc-100 dark:border-zinc-800/50 pb-2 last:border-0 last:pb-0">
                    <span className="text-xs font-semibold text-zinc-500 uppercase tracking-wider">
                      {col === 'Weight' ? 'Weight (kg)' : col}
                    </span>
                    {isEditing && !isReadOnlyField ? (
                      <input
                        type={constraints.type || "text"}
                        name={col}
                        value={editedMember?.[col] ?? ''}
                        onChange={handleChange}
                        maxLength={constraints.maxLength}
                        pattern={constraints.pattern}
                        title={constraints.title}
                        min={constraints.min}
                        max={constraints.max}
                        className="bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded px-2 py-1 w-full focus:ring-1 focus:ring-primary outline-none mt-1 text-sm text-zinc-900 dark:text-zinc-100"
                      />
                    ) : (
                      <span className="text-sm font-medium text-zinc-900 dark:text-zinc-100 break-words mt-1">
                        {col === 'Weight' && activeCard[col] ? (
                          /^\d+(\.\d+)?$/.test(String(activeCard[col])) ? `${activeCard[col]} kg` : activeCard[col]
                        ) : (
                          activeCard[col] || '-'
                        )}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Passport Photo Preview on the right (Wikipedia style layout) */}
            {cardImageUrl && (
              <div className="w-full lg:w-44 shrink-0 flex flex-col items-center justify-start border border-zinc-200 dark:border-zinc-700 bg-zinc-50/50 dark:bg-zinc-800/20 p-4 rounded-xl h-fit">
                <img
                  src={cardImageUrl}
                  alt={cardName}
                  className="w-28 h-36 rounded-md object-cover border-2 border-primary/30"
                  loading="lazy"
                />
                <span className="text-[10px] text-zinc-400 font-medium mt-2">Uploaded Photo</span>
              </div>
            )}
          </div>
          <div className="p-4 border-t border-zinc-200 dark:border-zinc-800 flex justify-end gap-2 bg-zinc-50 dark:bg-zinc-900/50">
            {isEditing ? (
              <>
                <button type="submit" className="flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg bg-primary text-white hover:bg-teal-700 transition-colors">
                  <Save size={16} /> Save
                </button>
                <button type="button" onClick={handleCancel} className="flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border border-zinc-300 dark:border-zinc-700 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors">
                  <X size={16} /> Cancel
                </button>
              </>
            ) : (
              <>
                {/* Image upload button */}
                <input
                  ref={imageInputRef}
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  className="hidden"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) handleImageUpload(cardId, file);
                    e.target.value = '';
                  }}
                />
                <button
                  type="button"
                  onClick={() => imageInputRef.current?.click()}
                  className="flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border border-teal-400 text-teal-600 dark:text-teal-400 hover:bg-teal-50 dark:hover:bg-teal-900/20 transition-colors"
                >
                  <Camera size={16} /> {cardImageUrl ? 'Change Photo' : 'Add Photo'}
                </button>
                {cardImageUrl && (
                  <button
                    type="button"
                    onClick={() => handleImageDelete(cardId)}
                    className="flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border border-rose-400 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-900/20 transition-colors"
                  >
                    <Trash2 size={16} /> Remove Photo
                  </button>
                )}
                <button type="button" onClick={() => handleEdit(activeCard)} className="flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border border-primary text-primary hover:bg-primary/10 transition-colors">
                  <Edit2 size={16} /> Edit
                </button>
                <button type="button" onClick={() => { handleDelete(activeCard._id || activeCard.id); setSelectedCardId(null); }} className="flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border border-rose-500 text-rose-500 hover:bg-rose-500/10 transition-colors">
                  <Trash2 size={16} /> Delete
                </button>
              </>
            )}
          </div>
        </form>
      </div>
    );
  };

  return (
    <div className="p-6 rounded-lg bg-surface-light dark:bg-surface-dark w-full shadow-soft border border-zinc-200 dark:border-zinc-800 flex flex-col h-[calc(100vh-100px)]">
      {/* Blink keyframe injected inline */}
      <style>{`
        @keyframes rowBlink {
          0%   { background-color: transparent; box-shadow: none; }
          40%  { background-color: rgba(20,184,166,0.18); box-shadow: inset 0 0 0 2px rgba(20,184,166,0.45); }
          100% { background-color: transparent; box-shadow: none; }
        }
        .row-blink {
          animation: rowBlink 0.6s ease-in-out 3;
        }
      `}</style>
      <div className="mb-6 flex flex-col md:flex-row justify-between items-start md:items-center gap-4 bg-zinc-50 dark:bg-zinc-900 p-4 rounded-xl border border-zinc-200 dark:border-zinc-800">
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 w-full md:w-auto">
          {/* Search Bar */}
          <div className="relative flex-grow min-w-[320px] md:min-w-[380px] w-full group">
            <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
              <Search className="h-4 w-4 text-zinc-400 group-focus-within:text-primary transition-colors" />
            </div>
            <input
              type="text"
              placeholder="Search..."
              value={globalFilter ?? ''}
              onChange={e => {
                const val = e.target.value;
                handleSearchChange(val);
                setIsSearchDropdownOpen(!!val);
              }}
              onFocus={() => setIsSearchDropdownOpen(!!globalFilter)}
              onBlur={() => setTimeout(() => setIsSearchDropdownOpen(false), 200)}
              maxLength="100"
              className="block w-full pl-10 pr-3 py-2.5 text-sm rounded-lg border focus:ring-2 focus:ring-primary focus:border-transparent outline-none transition-all bg-white dark:bg-zinc-800 border-zinc-200 dark:border-zinc-700 text-zinc-900 dark:text-white placeholder-zinc-400" />

            {/* Search Dropdown */}
            {isSearchDropdownOpen && globalFilter && (
              <div className="absolute top-full left-0 mt-1 w-full bg-white dark:bg-zinc-900 rounded-lg shadow-xl border border-zinc-200 dark:border-zinc-700 overflow-hidden z-50 animate-in fade-in zoom-in-95 duration-100">
                {(dataType === 'member' ? memberSearchFields : proteinSearchFields).map(field => (
                  <button
                    key={field.id}
                    type="button"
                    onClick={() => {
                      const query = globalFilter;
                      setColumnFilters(prev => [
                        ...prev.filter(f => f.id !== field.id),
                        { id: field.id, value: query }
                      ]);
                      setGlobalFilter('');
                      setSearchQuery('');
                      setIsSearchDropdownOpen(false);
                      fetchDATA(1, query);
                    }}
                    className="w-full text-left px-4 py-2 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-sm text-zinc-700 dark:text-zinc-300 flex items-center gap-2 border-b border-zinc-100 dark:border-zinc-800 last:border-0"
                  >
                    <span>Search <span className="font-bold text-zinc-950 dark:text-white">{field.label}</span> for:</span>
                    <span className="font-semibold italic text-primary">"{globalFilter}"</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Action Buttons */}
        <div className="flex flex-wrap items-center gap-2 w-full md:w-auto justify-end">
          <button
            onClick={() => fetchDATA()}
            disabled={showloading}
            className="flex items-center gap-2 px-4 py-2.5 text-sm font-medium rounded-lg transition-all duration-200 border bg-white dark:bg-zinc-800 border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-700 text-zinc-700 dark:text-zinc-300">
            <span className={showloading ? 'animate-spin' : ''}>
              {showloading ? '⟳' : '↻'}
            </span>
            <span>{showloading ? 'Loading...' : 'Refresh'}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              const anySelected = table.getIsAllRowsSelected() || table.getIsSomeRowsSelected();
              table.toggleAllRowsSelected(!anySelected);
            }}
            className="flex items-center gap-2 px-4 py-2.5 text-sm font-medium rounded-lg transition-all duration-200 border bg-white dark:bg-zinc-800 border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-700 text-zinc-700 dark:text-zinc-300">
            <span>{table.getIsAllRowsSelected() || table.getIsSomeRowsSelected() ? 'Deselect All' : 'Select All'}</span>
          </button>

          {Object.keys(rowSelection).length > 0 && (
            <button
              onClick={handleBulkDelete}
              className="flex items-center gap-2 px-4 py-2.5 text-sm font-medium rounded-lg transition-all duration-200 border bg-rose-50 dark:bg-rose-900/20 border-rose-200 dark:border-rose-800 text-rose-600 dark:text-rose-400 hover:bg-rose-100 dark:hover:bg-rose-900/40">
              <Trash2 size={16} />
              <span>Delete ({Object.keys(rowSelection).length})</span>
            </button>
          )}

          <button
            onClick={() => setIsImportModalOpen(true)}
            className="flex items-center gap-2 px-4 py-2.5 text-sm font-medium rounded-lg transition-all duration-200 border bg-teal-50 dark:bg-teal-900/20 border-teal-200 dark:border-teal-800 text-primary hover:bg-teal-100 dark:hover:bg-teal-900/40">
            Import
          </button>

          <button
            onClick={() => {
              setColumnFilters([]);
              setSearchQuery('');
              setGlobalFilter('');
              fetchDATA(1, '');
            }}
            className="flex items-center gap-2 px-4 py-2.5 text-sm font-medium rounded-lg transition-all duration-200 border bg-white dark:bg-zinc-800 border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-700 text-zinc-700 dark:text-zinc-300">
            Clear Filters
          </button>

          <button
            onClick={() => setIsFilterOpen(!isFilterOpen)}
            className={`flex items-center gap-2 px-4 py-2.5 text-sm font-medium rounded-lg transition-all duration-200 border ${isFilterOpen ? 'bg-primary/10 border-primary text-primary' : 'bg-white dark:bg-zinc-800 border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-300'}`}>
            <Filter size={16} />
            <span>Filters</span>
          </button>

          <button
            onClick={handleAddNew}
            className="flex items-center gap-2 px-5 py-2.5 text-sm font-semibold rounded-lg text-white bg-primary hover:bg-teal-700 shadow-md shadow-primary/20 transition-all active:scale-95">
            <Plus size={18} />
            <span>Add</span>
          </button>
        </div>
      </div>

      {/* Active Filter Tags */}
      {columnFilters.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 mb-4 bg-zinc-50 dark:bg-zinc-900/30 p-2.5 rounded-xl border border-dashed border-zinc-200 dark:border-zinc-800">
          <span className="text-xs font-bold text-zinc-500 dark:text-zinc-400 uppercase tracking-wider mr-1">Active Filters:</span>
          {columnFilters.map(filter => {
            const fieldLabel = dataType === 'member'
              ? (memberSearchFields.find(f => f.id === filter.id)?.label || filter.id)
              : (proteinSearchFields.find(f => f.id === filter.id)?.label || filter.id);
            return (
              <span key={filter.id} className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-primary/10 text-primary border border-primary/20">
                <span className="opacity-75">{fieldLabel}:</span>
                <span className="font-bold">{filter.value}</span>
                <button
                  type="button"
                  onClick={() => {
                    setColumnFilters(prev => prev.filter(f => f.id !== filter.id));
                    const isSearchField = (dataType === 'member' ? memberSearchFields : proteinSearchFields).some(sf => sf.id === filter.id);
                    if (isSearchField) {
                      setSearchQuery('');
                      setGlobalFilter('');
                      fetchDATA(1, '');
                    }
                  }}
                  className="p-0.5 hover:bg-primary/20 rounded-full transition-colors cursor-pointer"
                >
                  <X size={12} />
                </button>
              </span>
            );
          })}
          <button
            type="button"
            onClick={() => {
              setColumnFilters([]);
              setSearchQuery('');
              setGlobalFilter('');
              fetchDATA(1, '');
            }}
            className="text-xs text-rose-500 hover:text-rose-600 font-bold ml-2 transition-colors cursor-pointer"
          >
            Clear All
          </button>
        </div>
      )}

      {/* Advanced Filters Section */}
      {isFilterOpen && (
        <div className="mb-6 p-4 bg-zinc-50 dark:bg-zinc-900/50 rounded-xl border border-zinc-200 dark:border-zinc-800 grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-4 transition-all animate-in slide-in-from-top-2 duration-200">
          {(dataType === 'member' ? [
            { id: 'Gender', label: 'Gender', options: ['All', 'Male', 'Female', 'Other'] },
            { id: 'Billtype', label: 'Bill Type', options: ['All', 'Admission', 'Re-Admission', 'Renewal'] },
            { id: 'PlanType', label: 'Plan Type', options: ['All', ...uniquePlanTypes] },
            { id: 'PlanPeriod', label: 'Plan Period', options: ['All', ...uniquePlanPeriods] },
            { id: 'computed_status', label: 'Status', options: ['All', 'Active', 'Expired', 'Inactive', 'Archived'] },
          ] : [
            { id: 'Year', label: 'Year', options: ['All', ...uniqueYears] },
            { id: 'Month', label: 'Month', options: ['All', ...uniqueMonths] },
            { id: 'Brand', label: 'Brand', options: ['All', ...uniqueBrands] },
            { id: 'Weight', label: 'Weight', options: ['All', ...uniqueWeights] },
            { id: 'status', label: 'Status', options: ['All', 'Active', 'Archived'] },
            { id: 'qty_limit', label: 'Quantity', options: ['All', '5 or less'] },
            { id: 'expiry_limit', label: 'Expiry', options: ['All', 'Expiring in 2 months'] },
          ]).map(filter => {
            const currentValue = columnFilters.find(f => f.id === filter.id)?.value || 'All';
            return (
              <div key={filter.id} className="space-y-1">
                <label className="text-xs font-semibold text-zinc-500 dark:text-zinc-400 uppercase tracking-wider">{filter.label}</label>
                <select
                  value={currentValue}
                  onChange={e => {
                    const val = e.target.value;
                    setColumnFilters(old => {
                      const newFilters = old.filter(f => f.id !== filter.id);
                      if (val && val !== 'All') {
                        newFilters.push({ id: filter.id, value: val });
                      }
                      return newFilters;
                    });
                  }}
                  className="w-full px-3 py-2 text-sm rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white focus:ring-1 focus:ring-primary outline-none"
                >
                  {filter.options.map(opt => (
                    <option key={opt} value={opt}>{opt}</option>
                  ))}
                </select>
              </div>
            );
          })}
          <div className="col-span-full flex justify-end mt-2">
            <button
              onClick={() => {
                setColumnFilters([]);
                setSearchQuery('');
                setGlobalFilter('');
                fetchDATA(1, '');
              }}
              className="text-sm text-zinc-500 hover:text-rose-500 transition-colors flex items-center gap-1 font-semibold cursor-pointer">
              <RefreshCcw size={14} /> Reset Filters
            </button>
          </div>
        </div>
      )}

      <ImportDataModal
        isOpen={isImportModalOpen}
        onClose={() => setIsImportModalOpen(false)}
        onSuccess={() => fetchDATA()}
        dataType={dataType}
      />

      <AddMemberModal
        isOpen={isAddMemberModalOpen}
        onClose={() => setIsAddMemberModalOpen(false)}
        onSuccess={() => fetchDATA()}
      />
      <AddProteinModal
        isOpen={isAddProteinModalOpen}
        onClose={() => setIsAddProteinModalOpen(false)}
        onSuccess={() => fetchDATA()}
      />

      <ConfirmModal
        isOpen={confirmModal.isOpen}
        title={confirmModal.title}
        message={confirmModal.message}
        onClose={() => setConfirmModal({ isOpen: false, action: null, title: '', message: '' })}
        onConfirm={confirmModal.action}
        confirmText="Delete"
        isDestructive={true}
      />

      <CardDetailsModal />

      <div className="flex-1 min-h-0 overflow-y-auto pb-4 stitch-scrollbar grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
        {table.getRowModel().rows.map(row => {
          const rowId = row.original._id || row.original.id;
          const isHighlighted = blinkingId && rowId === blinkingId;
          const cardName = row.original.Name || row.original.ProductName || row.original[allColumns[0]] || 'Unknown';
          const cardImgUrl = row.original.imageUrl;

          const getStatusBadgeClass = (status) => {
            const s = (status || '').toLowerCase();
            if (s.includes('active')) {
              return 'bg-emerald-50 text-emerald-700 dark:bg-emerald-900/20 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800/60';
            }
            if (s.includes('expired') || s.includes('unpaid') || s.includes('overdue')) {
              return 'bg-rose-50 text-rose-700 dark:bg-rose-900/20 dark:text-rose-400 border border-rose-200 dark:border-rose-800/60';
            }
            if (s.includes('pending') || s.includes('partial')) {
              return 'bg-amber-50 text-amber-700 dark:bg-amber-900/20 dark:text-amber-400 border border-amber-200 dark:border-amber-800/60';
            }
            return 'bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300 border border-zinc-200 dark:border-zinc-700';
          };

          return (
            <div
              key={row.id}
              onClick={() => setSelectedCardId(rowId)}
              style={{ height: "10rem" }}
              className={`cursor-pointer flex flex-row p-4 rounded-xl border gap-4 transition-all duration-200 items-start ${isHighlighted ? 'row-blink' : 'border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-800/80 shadow-sm hover:shadow-md hover:border-primary/40'}`}
            >
              {/* Left side: Large square image or avatar */}
              <div className="flex-shrink-0">
                <Avatar
                  src={cardImgUrl}
                  name={cardName}
                  size={88}
                  roundedClass="rounded-lg"
                  className="border border-zinc-200 dark:border-zinc-700 shadow-sm"
                />
              </div>

              {/* Right side: details */}
              <div className="flex-grow min-w-0 flex flex-col gap-1">
                {/* Name and Checkbox row */}
                <div className="flex justify-between items-start">
                  <h3 className="font-bold text-base text-zinc-900 dark:text-zinc-100 truncate leading-snug">
                    {cardName}
                  </h3>
                  <div className="flex-shrink-0 ml-2" onClick={e => e.stopPropagation()}>
                    <IndeterminateCheckbox
                      {...{
                        checked: row.getIsSelected(),
                        disabled: !row.getCanSelect(),
                        indeterminate: row.getCanSelect() && row.getIsSelected() ? false : undefined,
                        onChange: row.getToggleSelectedHandler(),
                      }}
                    />
                  </div>
                </div>

                {dataType === 'member' ? (
                  <>
                    {/* Membership ID */}
                    {row.original.MembershipReceiptnumber && (
                      <div className="text-xs text-zinc-500 dark:text-zinc-400">
                        <span className="truncate">ID: <span className="font-semibold text-zinc-800 dark:text-zinc-200">{row.original.MembershipReceiptnumber}</span></span>
                      </div>
                    )}

                    {/* Mobile */}
                    {row.original.Mobile && (
                      <div className="text-xs text-zinc-500 dark:text-zinc-400">
                        <span className="truncate">Mobile: <span className="font-semibold text-zinc-800 dark:text-zinc-200">{row.original.Mobile}</span></span>
                      </div>
                    )}

                    {/* Whatsapp */}
                    {row.original.Whatsapp && (
                      <div className="text-xs text-zinc-500 dark:text-zinc-400">
                        <span className="truncate">WhatsApp: <span className="font-semibold text-zinc-800 dark:text-zinc-200">{row.original.Whatsapp}</span></span>
                      </div>
                    )}

                    {/* Next Due Date */}
                    {row.original.NextDuedate && (
                      <div className="text-xs text-zinc-500 dark:text-zinc-400">
                        <span className="truncate">Due: <span className="font-semibold text-zinc-800 dark:text-zinc-200">{row.original.NextDuedate}</span></span>
                      </div>
                    )}

                    {/* Status chip */}
                    {row.original.computed_status && (
                      <div className="mt-1 flex">
                        <span className={`px-2 py-0.5 rounded-full text-[9px] font-bold uppercase tracking-wider ${getStatusBadgeClass(row.original.computed_status)}`}>
                          {row.original.computed_status}
                        </span>
                      </div>
                    )}
                  </>
                ) : (
                  /* Fallback for Protein or other dataTypes */
                  <div className="space-y-0.5 mt-0.5">
                    {row.original.isDeleted && (
                      <div className="mb-1 flex">
                        <span className="px-2 py-0.5 rounded-full text-[9px] font-bold uppercase tracking-wider bg-rose-50 text-rose-700 dark:bg-rose-900/20 dark:text-rose-400 border border-rose-200 dark:border-rose-800/60">
                          Archived
                        </span>
                      </div>
                    )}
                    {allColumns.filter(col => col !== 'Name' && col !== 'ProductName').slice(0, 4).map(col => (
                      <div key={col} className="flex justify-between items-center text-xs gap-2">
                        <span className="text-zinc-500 dark:text-zinc-400 font-medium capitalize flex-shrink-0 truncate max-w-[80px]" title={col}>{col}:</span>
                        <span className="text-zinc-800 dark:text-zinc-200 truncate font-semibold" title={row.original[col]}>{row.original[col] || '-'}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Pagination Controls — Server-Side */}
      <div className="flex items-center justify-between px-4 py-3 border-t border-zinc-200 dark:border-zinc-700 bg-zinc-50/50 dark:bg-zinc-900/50">
        <div className="flex-1 flex justify-between sm:hidden">
          <button
            onClick={() => goToPage(currentPage - 1)}
            disabled={currentPage <= 1}
            className="relative inline-flex items-center px-4 py-2 border border-zinc-300 text-sm font-medium rounded-md text-zinc-700 bg-white hover:bg-zinc-50 disabled:opacity-50"
          >
            Previous
          </button>
          <button
            onClick={() => goToPage(currentPage + 1)}
            disabled={currentPage >= totalPages}
            className="ml-3 relative inline-flex items-center px-4 py-2 border border-zinc-300 text-sm font-medium rounded-md text-zinc-700 bg-white hover:bg-zinc-50 disabled:opacity-50"
          >
            Next
          </button>
        </div>
        <div className="hidden sm:flex-1 sm:flex sm:items-center sm:justify-between">
          <div className="flex items-center gap-4">
            <p className="text-sm text-zinc-700 dark:text-zinc-300">
              Showing <span className="font-medium">{totalRecords === 0 ? 0 : (currentPage - 1) * serverPageSize + 1}</span> to <span className="font-medium">{Math.min(currentPage * serverPageSize, totalRecords)}</span> of{' '}
              <span className="font-medium">{totalRecords}</span> results
            </p>
            <select
              value={serverPageSize}
              onChange={e => { const newSize = Number(e.target.value); setServerPageSize(newSize); setCurrentPage(1); fetchDATA(1, searchQuery, newSize); }}
              className="text-sm border border-zinc-300 dark:border-zinc-600 rounded px-2 py-1 bg-white dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300"
            >
              {[15, 30, 50, 100].map(size => (
                <option key={size} value={size}>{size} / page</option>
              ))}
            </select>
          </div>
          <div>
            <nav className="relative z-0 inline-flex rounded-md shadow-sm -space-x-px" aria-label="Pagination">
              <button
                onClick={() => goToPage(1)}
                disabled={currentPage <= 1}
                className="relative inline-flex items-center px-2 py-2 rounded-l-md border border-zinc-300 bg-white text-sm font-medium text-zinc-500 hover:bg-zinc-50 disabled:opacity-50 dark:bg-zinc-800 dark:border-zinc-600 dark:text-zinc-400"
              >
                <span className="sr-only">First</span>
                <ChevronsLeft className="h-4 w-4" />
              </button>
              <button
                onClick={() => goToPage(currentPage - 1)}
                disabled={currentPage <= 1}
                className="relative inline-flex items-center px-2 py-2 border border-zinc-300 bg-white text-sm font-medium text-zinc-500 hover:bg-zinc-50 disabled:opacity-50 dark:bg-zinc-800 dark:border-zinc-600 dark:text-zinc-400"
              >
                <span className="sr-only">Previous</span>
                <ChevronLeft className="h-4 w-4" />
              </button>
              <span className="relative inline-flex items-center px-4 py-2 border border-zinc-300 bg-white text-sm font-medium text-zinc-700 dark:bg-zinc-800 dark:border-zinc-600 dark:text-zinc-300">
                Page {currentPage} of {totalPages}
              </span>
              <button
                onClick={() => goToPage(currentPage + 1)}
                disabled={currentPage >= totalPages}
                className="relative inline-flex items-center px-2 py-2 border border-zinc-300 bg-white text-sm font-medium text-zinc-500 hover:bg-zinc-50 disabled:opacity-50 dark:bg-zinc-800 dark:border-zinc-600 dark:text-zinc-400"
              >
                <span className="sr-only">Next</span>
                <ChevronRight className="h-4 w-4" />
              </button>
              <button
                onClick={() => goToPage(totalPages)}
                disabled={currentPage >= totalPages}
                className="relative inline-flex items-center px-2 py-2 rounded-r-md border border-zinc-300 bg-white text-sm font-medium text-zinc-500 hover:bg-zinc-50 disabled:opacity-50 dark:bg-zinc-800 dark:border-zinc-600 dark:text-zinc-400"
              >
                <span className="sr-only">Last</span>
                <ChevronsRight className="h-4 w-4" />
              </button>
            </nav>
          </div>
        </div>
      </div>
    </div>
  );
}
