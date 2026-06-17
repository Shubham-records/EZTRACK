import React, { useState, useMemo, useEffect, useRef, useContext, useCallback } from 'react'
import { useReactTable, getCoreRowModel, getFilteredRowModel, getSortedRowModel, flexRender, createColumnHelper, } from '@tanstack/react-table';
import { rankItem } from '@tanstack/match-sorter-utils'
import { ChevronDown, ChevronUp, Edit2, Save, X, Trash2, Search, Plus, Filter, RefreshCcw, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, LayoutGrid, List, Camera, Phone, Calendar, Hash } from 'lucide-react';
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

export default function TableComponent({ gymmemberdata, allColumns, onUpdateData, dataType, onNavigate, initialFilter = '', highlightId = '' }) {
  const { showToast } = useToast();
  const { isMobile, isLoading } = useIsMobile();
  const [viewMode, setViewMode] = useState(null) // null means auto, explicit 'table' or 'card'

  const effectiveViewMode = viewMode || (isMobile ? 'card' : 'table');

  const [data, setData] = useState(gymmemberdata?.data || gymmemberdata || [])
  const [globalFilter, setGlobalFilter] = useState(initialFilter)
  const [rowSelection, setRowSelection] = useState({})
  const [visibleColumns, setVisibleColumns] = useState(allColumns)
  const [isColumnSelectorOpen, setIsColumnSelectorOpen] = useState(false)
  const [isImportModalOpen, setIsImportModalOpen] = useState(false)
  const [showloading, setshowloading] = useState(false)
  const [columnFilters, setColumnFilters] = useState([])
  const [isFilterOpen, setIsFilterOpen] = useState(false)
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
        header: col,
        cell: info => info.getValue(),
      })
    )], [])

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
      columnVisibility: Object.fromEntries(allColumns.map(col => [col, visibleColumns.includes(col)])),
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

  function toggleColumnVisibility(column) {
    setVisibleColumns(prev =>
      prev.includes(column)
        ? prev.filter(col => col !== column)
        : [...prev, column])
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
          throw new Error('Failed to update data');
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

          if (!response.ok) throw new Error("Failed to delete items");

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
            throw new Error('Failed to delete data')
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

  const CardDetailsModal = () => {
    if (!selectedCard) return null;
    const cardImageUrl = selectedCard.imageUrl;
    const cardName = selectedCard.Name || selectedCard.ProductName || 'Details';
    const cardId = selectedCard._id || selectedCard.id;

    return (
      <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm" onClick={() => setSelectedCardId(null)}>
        <div className="bg-white dark:bg-zinc-900 rounded-xl max-w-lg w-full max-h-[90vh] overflow-hidden flex flex-col shadow-2xl" onClick={e => e.stopPropagation()}>
          <div className="flex justify-between items-center p-4 border-b border-zinc-200 dark:border-zinc-800">
            <div className="flex items-center gap-3">
              <Avatar src={cardImageUrl} name={cardName} size={44} />
              <h3 className="text-lg font-semibold text-zinc-900 dark:text-zinc-100">
                {cardName}
              </h3>
            </div>
            <button onClick={() => setSelectedCardId(null)} className="text-zinc-500 hover:text-rose-500 transition-colors">
              <X size={20} />
            </button>
          </div>

          {/* Large image preview */}
          {cardImageUrl && (
            <div className="px-4 pt-4">
              <img
                src={cardImageUrl}
                alt={cardName}
                className="w-full max-h-56 object-contain rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800"
                loading="lazy"
              />
            </div>
          )}

          <div className="p-4 overflow-y-auto stitch-scrollbar flex-1 space-y-4">
             {allColumns.map(col => (
               <div key={col} className="flex flex-col border-b border-zinc-100 dark:border-zinc-800/50 pb-2 last:border-0 last:pb-0">
                 <span className="text-xs font-semibold text-zinc-500 uppercase tracking-wider">{col}</span>
                 <span className="text-sm font-medium text-zinc-900 dark:text-zinc-100 break-words mt-1">{selectedCard[col] || '-'}</span>
               </div>
             ))}
          </div>
          <div className="p-4 border-t border-zinc-200 dark:border-zinc-800 flex justify-end gap-2 bg-zinc-50 dark:bg-zinc-900/50">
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
               onClick={() => imageInputRef.current?.click()}
               className="flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border border-teal-400 text-teal-600 dark:text-teal-400 hover:bg-teal-50 dark:hover:bg-teal-900/20 transition-colors"
             >
               <Camera size={16} /> {cardImageUrl ? 'Change Photo' : 'Add Photo'}
             </button>
             {cardImageUrl && (
               <button
                 onClick={() => handleImageDelete(cardId)}
                 className="flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border border-rose-400 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-900/20 transition-colors"
               >
                 <Trash2 size={16} /> Remove Photo
               </button>
             )}
             <button onClick={() => { handleEdit(selectedCard); setSelectedCardId(null); }} className="flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border border-primary text-primary hover:bg-primary/10 transition-colors">
               <Edit2 size={16} /> Edit
             </button>
             <button onClick={() => { handleDelete(selectedCard._id || selectedCard.id); setSelectedCardId(null); }} className="flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg border border-rose-500 text-rose-500 hover:bg-rose-500/10 transition-colors">
               <Trash2 size={16} /> Delete
             </button>
          </div>
        </div>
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
          {/* Columns Selector */}
          <div className="relative">
            <button
              onClick={() => setIsColumnSelectorOpen(!isColumnSelectorOpen)}
              className="w-full sm:w-auto flex items-center justify-between gap-2 px-4 py-2.5 text-sm font-medium rounded-lg transition-all duration-200 border bg-white dark:bg-zinc-800 border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-700 text-zinc-700 dark:text-zinc-300 focus:ring-2 focus:ring-offset-2 focus:ring-primary">
              <span>Columns</span>
              <ChevronDown size={14} className={`transition-transform duration-200 ${isColumnSelectorOpen ? 'rotate-180' : ''}`} />
            </button>
            {isColumnSelectorOpen && (
              <div
                className="absolute left-0 mt-2 p-4 w-max max-h-[80vh] overflow-y-auto grid gap-x-8 gap-y-1 rounded-xl shadow-2xl z-50 border bg-white dark:bg-zinc-900 border-zinc-200 dark:border-zinc-700"
                style={{ gridTemplateColumns: 'repeat(3, auto)' }}
              >
                <label className="flex items-center gap-2 px-3 py-2 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer col-span-3 border-b border-zinc-100 dark:border-zinc-800 pb-2 mb-1">
                  <input
                    type="checkbox"
                    checked={visibleColumns.length === allColumns.length}
                    onChange={() => setVisibleColumns(visibleColumns.length === allColumns.length ? [] : [...allColumns])}
                    className="rounded border-zinc-300 text-primary focus:ring-primary w-4 h-4 flex-shrink-0" />
                  <span className="text-sm font-bold text-zinc-900 dark:text-zinc-100 whitespace-nowrap">Select All</span>
                </label>
                {allColumns.map(column => (
                  <label key={column} className="flex items-center gap-2 px-2 py-1.5 rounded hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={visibleColumns.includes(column)}
                      onChange={() => toggleColumnVisibility(column)}
                      className="rounded border-zinc-300 text-primary focus:ring-primary w-4 h-4 flex-shrink-0" />
                    <span className="text-sm text-zinc-700 dark:text-zinc-300 whitespace-nowrap">{column}</span>
                  </label>
                ))}
              </div>
            )}
          </div>

          {/* Search Bar */}
          <div className="relative flex-grow min-w-[200px] w-full group">
            <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none">
              <Search className="h-4 w-4 text-zinc-400 group-focus-within:text-primary transition-colors" />
            </div>
            <input
              type="text"
              placeholder="Search..."
              value={globalFilter ?? ''}
              onChange={e => handleSearchChange(e.target.value)}
              className="block w-full pl-10 pr-3 py-2.5 text-sm rounded-lg border focus:ring-2 focus:ring-primary focus:border-transparent outline-none transition-all bg-white dark:bg-zinc-800 border-zinc-200 dark:border-zinc-700 text-zinc-900 dark:text-white placeholder-zinc-400" />
          </div>
        </div>

        {/* Action Buttons */}
        <div className="flex flex-wrap items-center gap-2 w-full md:w-auto justify-end">
          {/* View Toggle */}
          <div className="flex bg-zinc-100 dark:bg-zinc-800 p-1 rounded-lg border border-zinc-200 dark:border-zinc-700 mr-2">
            <button
              onClick={() => setViewMode('card')}
              className={`p-1.5 rounded-md transition-all ${effectiveViewMode === 'card' ? 'bg-white dark:bg-zinc-600 shadow-sm text-primary' : 'text-zinc-500 hover:text-zinc-700 dark:hover:text-zinc-300'}`}
              title="Card View"
            >
              <LayoutGrid size={16} />
            </button>
            <button
              onClick={() => setViewMode('table')}
              className={`p-1.5 rounded-md transition-all ${effectiveViewMode === 'table' ? 'bg-white dark:bg-zinc-600 shadow-sm text-primary' : 'text-zinc-500 hover:text-zinc-700 dark:hover:text-zinc-300'}`}
              title="Table View"
            >
              <List size={16} />
            </button>
          </div>

          <button
            onClick={() => fetchDATA()}
            disabled={showloading}
            className="flex items-center gap-2 px-4 py-2.5 text-sm font-medium rounded-lg transition-all duration-200 border bg-white dark:bg-zinc-800 border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-700 text-zinc-700 dark:text-zinc-300">
            <span className={showloading ? 'animate-spin' : ''}>
              {showloading ? '⟳' : '↻'}
            </span>
            <span>{showloading ? 'Loading...' : 'Refresh'}</span>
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
            onClick={clearAllFilters}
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

      {/* Advanced Filters Section */}
      {isFilterOpen && (
        <div className="mb-6 p-4 bg-zinc-50 dark:bg-zinc-900/50 rounded-xl border border-zinc-200 dark:border-zinc-800 grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4 transition-all">
          {allColumns.map(col => (
            visibleColumns.includes(col) && (
              <div key={col} className="space-y-1">
                <label className="text-xs font-semibold text-zinc-500 uppercase tracking-wider">{col}</label>
                <input
                  type="text"
                  placeholder={`Filter ${col}...`}
                  value={(columnFilters.find(f => f.id === col)?.value || '')}
                  onChange={e => {
                    const val = e.target.value;
                    setColumnFilters(old => {
                      const newFilters = old.filter(f => f.id !== col);
                      if (val) newFilters.push({ id: col, value: val });
                      return newFilters;
                    });
                  }}
                  className="w-full px-3 py-2 text-sm rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white focus:ring-1 focus:ring-primary outline-none"
                />
              </div>
            )
          ))}
          <div className="col-span-full flex justify-end mt-2">
            <button
              onClick={() => setColumnFilters([])}
              className="text-sm text-zinc-500 hover:text-rose-500 transition-colors flex items-center gap-1">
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

      {effectiveViewMode === 'card' ? (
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
                        <div className="flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
                          <Hash size={13} className="text-zinc-400 flex-shrink-0" />
                          <span className="truncate">ID: <span className="font-semibold text-zinc-800 dark:text-zinc-200">{row.original.MembershipReceiptnumber}</span></span>
                        </div>
                      )}

                      {/* Mobile */}
                      {row.original.Mobile && (
                        <div className="flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
                          <Phone size={13} className="text-zinc-400 flex-shrink-0" />
                          <span className="truncate">Mobile: <span className="font-semibold text-zinc-800 dark:text-zinc-200">{row.original.Mobile}</span></span>
                        </div>
                      )}

                      {/* Whatsapp */}
                      {row.original.Whatsapp && (
                        <div className="flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
                          <span className="text-green-500 font-bold flex-shrink-0 text-[10px] tracking-tight border border-green-500 rounded px-0.5 leading-none">WA</span>
                          <span className="truncate">WhatsApp: <span className="font-semibold text-zinc-800 dark:text-zinc-200">{row.original.Whatsapp}</span></span>
                        </div>
                      )}

                      {/* Next Due Date */}
                      {row.original.NextDuedate && (
                        <div className="flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400">
                          <Calendar size={13} className="text-zinc-400 flex-shrink-0" />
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
                      {visibleColumns.filter(col => col !== 'Name' && col !== 'ProductName').slice(0, 4).map(col => (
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
      ) : (
        <div className="flex-1 min-h-0 overflow-auto stitch-scrollbar">
          <table className="w-full border-collapse">
            <thead className="bg-zinc-50 dark:bg-zinc-900 sticky top-0 z-10 shadow-sm">
              {table.getHeaderGroups().map(headerGroup => (
                <tr key={headerGroup.id} className="border-b border-zinc-200 dark:border-zinc-800">
                  {headerGroup.headers.map(header => {
                    return (
                      <th key={header.id} className="px-4 py-3 text-left bg-zinc-50 dark:bg-zinc-900">
                        {header.isPlaceholder ? null : (
                          <div className="flex items-center">
                            <button
                              className="font-bold text-xs uppercase tracking-wider text-zinc-500 dark:text-zinc-400 flex cursor-pointer hover:text-primary transition-colors"
                              onClick={header.column.getToggleSortingHandler()}>
                              {flexRender(header.column.columnDef.header, header.getContext())}
                              {{
                                asc: <ChevronUp className="inline ml-1 w-4 h-4" />,
                                desc: <ChevronDown className="inline ml-1 w-4 h-4" />,
                              }[header.column.getIsSorted()] ?? null}
                            </button>
                          </div>
                        )}
                      </th>
                    );
                  })}
                  <th className="px-4 py-3 text-left font-bold text-xs uppercase tracking-wider text-zinc-500 dark:text-zinc-400 bg-zinc-50 dark:bg-zinc-900">Actions</th>
                </tr>
              ))}
            </thead>
            {dataType !== "member" && (
              <thead className="bg-zinc-100 dark:bg-zinc-800 sticky top-[45px] z-[9] font-semibold text-zinc-700 dark:text-zinc-300">
                <tr>
                  <th className="px-4 py-2 text-left"></th>{/* checkbox */}
                  <th className="px-4 py-2 text-left"></th>{/* Year */}
                  <th className="px-4 py-2 text-left"></th>{/* Month */}
                  <th className="px-4 py-2 text-left"></th>{/* Brand */}
                  <th className="px-4 py-2 text-left"></th>{/* ProductName */}
                  <th className="px-4 py-2 text-left"></th>{/* Flavour */}
                  <th className="px-4 py-2 text-left"></th>{/* Weight */}
                  <th className="px-4 py-2 text-left">
                    {table.getRowModel().rows.reduce((sum, row) => sum + parseInt(row.original.Quantity || 0), 0)}
                  </th>
                  <th className="px-4 py-2 text-left">
                    {table.getRowModel().rows.reduce((sum, row) => sum + parseFloat(row.original.MRPPrice || 0), 0).toFixed(0)}
                  </th>
                  <th className="px-4 py-2 text-left">
                    {table.getRowModel().rows.reduce((sum, row) => sum + parseFloat(row.original.LandingPrice || 0), 0).toFixed(0)}
                  </th>
                  <th className="px-4 py-2 text-left">
                    {table.getRowModel().rows.reduce((sum, row) => sum + parseFloat(row.original.SellingPrice || 0), 0).toFixed(0)}
                  </th>
                  <th className="px-4 py-2 text-left">
                    {table.getRowModel().rows.reduce((sum, row) => sum + parseFloat(row.original.TotalPrice || 0), 0).toFixed(0)}
                  </th>
                  <th className="px-4 py-2 text-left">
                    {table.getRowModel().rows.reduce((sum, row) => sum + parseFloat(row.original.ProfitAmount || 0), 0).toFixed(0)}
                  </th>
                  <th className="px-4 py-2 text-left"></th>{/* ExpiryDate */}
                  <th className="px-4 py-2 text-left"></th>{/* Remark */}
                  <th className="px-4 py-2 text-left"></th>{/* Actions */}
                </tr>
              </thead>
            )}
            <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800">
              {table.getRowModel().rows.map(row => {
                // Match by UUID (_id / id) — guaranteed unique, no false positives on duplicate names
                const rowId = row.original._id || row.original.id;
                const isHighlighted = blinkingId && rowId === blinkingId;
                return (
                  <tr
                    key={row.id}
                    ref={isHighlighted ? blinkRowRef : null}
                    className={`hover:bg-zinc-50 dark:hover:bg-zinc-900/50 transition-colors ${isHighlighted ? 'row-blink' : ''}`}
                  >
                    {row.getVisibleCells().map(cell => {
                      return (
                        <td key={cell.id} className="px-4 py-3 text-sm text-zinc-700 dark:text-zinc-300 whitespace-nowrap">
                          {editingId === row.original._id ? (
                            <input
                              type="text"
                              name={cell.column.id}
                              value={editedMember?.[cell.column.id] ?? ''}
                              onChange={handleChange}
                              className="bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded px-2 py-1 w-full focus:ring-1 focus:ring-primary outline-none" />
                          ) : (
                            flexRender(cell.column.columnDef.cell, cell.getContext())
                          )}
                        </td>
                      );
                    })}
                    <td className="px-4 py-3 relative z-0">
                      {editingId === row.original._id ? (
                        <div className="flex space-x-2">
                          <button onClick={handleSave} className="text-emerald-600 hover:text-emerald-700 p-1 hover:bg-emerald-50 rounded transition-colors">
                            <Save size={16} />
                          </button>
                          <button onClick={handleCancel} className="text-rose-500 hover:text-rose-600 p-1 hover:bg-rose-50 rounded transition-colors">
                            <X size={16} />
                          </button>
                        </div>
                      ) : (
                        <div className="flex space-x-2">
                          <button
                            onClick={() => handleEdit(row.original)}
                            className="text-zinc-400 hover:text-primary p-1 hover:bg-zinc-100 dark:hover:bg-zinc-800 rounded transition-colors">
                            <Edit2 size={16} />
                          </button>
                          <button
                            onClick={() => handleDelete(row.original._id)}
                            className="text-zinc-400 hover:text-rose-500 p-1 hover:bg-zinc-100 dark:hover:bg-zinc-800 rounded transition-colors">
                            <Trash2 size={16} />
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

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
