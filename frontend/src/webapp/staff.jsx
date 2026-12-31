import React, { useState, useEffect } from 'react';
import { useToast } from "@/context/ToastContext";
import { 
    User, Shield, Trash2, Plus, Loader2, Pencil, Search, 
    Check, X, FileText, Upload, Calendar, Eye, MapPin, 
    Mail, Phone, Info, Briefcase, FileDown, CheckSquare, Square, RotateCcw
} from 'lucide-react';
import {
    api,
    clearSettingsCache,
    getSessionUserId,
    isPrimaryOwnerSession,
} from '@/lib/api';
import ConfirmModal from './components/ConfirmModal';
import PassportPhotoPicker from '@/components/PassportPhotoPicker';

const ROLE_RANK = {
    OWNER: 3,
    MANAGER: 2,
    STAFF: 1,
};

const AVAILABLE_PERMISSIONS = [
    { value: 'view_members', label: 'View Members' },
    { value: 'manage_members', label: 'Manage Members' },
    { value: 'view_billing', label: 'View Billing' },
    { value: 'manage_billing', label: 'Manage Billing' },
    { value: 'view_expenses', label: 'View Expenses' },
    { value: 'manage_expenses', label: 'Manage Expenses' },
    { value: 'view_inventory', label: 'View Inventory' },
    { value: 'manage_inventory', label: 'Manage Inventory' },
    { value: 'view_settings', label: 'View Settings' },
    { value: 'manage_settings', label: 'Manage Settings' }
];

export default function StaffComponent({ onNavigate }) {
    const { showToast } = useToast();
    const [staff, setStaff] = useState([]);
    const [branches, setBranches] = useState([]);
    const [currentUser, setCurrentUser] = useState(null);
    const [loading, setLoading] = useState(true);
    const [isSubmitting, setIsSubmitting] = useState(false);
    
    // Modal states
    const [showModal, setShowModal] = useState(false);
    const [selectedStaff, setSelectedStaff] = useState(null); // null = add, object = edit
    const [activeTab, setActiveTab] = useState('account'); // account | personal | document | photo
    const [confirmModal, setConfirmModal] = useState({ isOpen: false, action: null, title: '', message: '' });
    const [viewMode, setViewMode] = useState('active'); // active | archived
    
    // Search and filters
    const [searchQuery, setSearchQuery] = useState('');
    const [roleFilter, setRoleFilter] = useState('ALL');
    const [selectedIds, setSelectedIds] = useState([]);
    
    // Form fields
    const [formData, setFormData] = useState({
        username: '',
        password: '',
        role: 'STAFF',
        permissions: [],
        branchIds: [],
        fullName: '',
        phone: '',
        email: null,
        address: '',
        gender: '',
        dob: '',
        joiningDate: '',
        documentType: 'Aadhaar',
        documentNumber: ''
    });

    // File uploads
    const [photoFile, setPhotoFile] = useState(null);
    const [photoPreview, setPhotoPreview] = useState(null);
    const [docFile, setDocFile] = useState(null);
    const [docName, setDocName] = useState('');

    useEffect(() => {
        fetchStaff();
        const handleAccountUpdated = () => {
            fetchCurrentUser();
            fetchStaff();
        };
        window.addEventListener('ezt-account-updated', handleAccountUpdated);
        return () => {
            window.removeEventListener('ezt-account-updated', handleAccountUpdated);
        };
    }, [viewMode]);

    useEffect(() => {
        fetchBranches();
        fetchCurrentUser();
    }, []);

    const fetchCurrentUser = async () => {
        try {
            const response = await api.get('/api/auth/me', { skipCache: true, cache: 'no-store' });
            if (response.ok) {
                setCurrentUser(response.data);
            }
        } catch (error) {
            console.error("Failed to fetch current user:", error);
        }
    };

    const fetchStaff = async () => {
        setLoading(true);
        try {
            const url = viewMode === 'archived'
                ? '/api/staff?archived=true'
                : '/api/staff?includeOwner=true';
            const response = await api.get(url, { skipCache: true, cache: 'no-store' });
            if (response.ok) {
                setStaff(response.data);
            }
        } catch (error) {
            console.error("Failed to fetch staff:", error);
            showToast("Failed to load staff list", "error");
        } finally {
            setLoading(false);
        }
    };

    const fetchBranches = async () => {
        try {
            const response = await api.get('/api/branch-details/all');
            if (response.ok) {
                setBranches(response.data);
            }
        } catch (error) {
            console.error("Failed to fetch branches:", error);
        }
    };

    const isPrimaryOwner = currentUser?.role === 'OWNER' && isPrimaryOwnerSession();
    const currentUserId = getSessionUserId();

    const isOwnRow = (member) => {
        if (!member || !currentUser) return false;
        if (member.isPrimaryOwner) return isPrimaryOwner;
        if (currentUserId && member.id === currentUserId) return true;
        return Boolean(currentUser.username && member.username === currentUser.username);
    };

    const canModifyMember = (member) => {
        if (!currentUser || !member || member.isPrimaryOwner) return false;
        if (isPrimaryOwner) return true;
        const actorRank = ROLE_RANK[currentUser.role] || 0;
        const targetRank = ROLE_RANK[member.role] || 0;
        return actorRank > targetRank;
    };

    const canArchiveMember = (member) => {
        if (!member || member.isPrimaryOwner || isOwnRow(member)) return false;
        return canModifyMember(member);
    };

    const canRestoreMember = (member) => {
        if (!member || member.isPrimaryOwner) return false;
        return canModifyMember(member);
    };

    const canPermanentDeleteMember = (member) => {
        if (!currentUser || currentUser.role !== 'OWNER') return false;
        if (!member || member.isPrimaryOwner || isOwnRow(member)) return false;
        return canModifyMember(member);
    };

    const canUseBulkDelete = currentUser?.role === 'OWNER';

    const canSelectMember = (member) => {
        if (!canUseBulkDelete || !member || member.isPrimaryOwner || isOwnRow(member)) return false;
        return canModifyMember(member);
    };

    const canAddStaff = currentUser?.role === 'OWNER' || currentUser?.role === 'MANAGER';

    const openAddModal = () => {
        if (!canAddStaff) return;
        setSelectedStaff(null);
        setActiveTab('account');
        setPhotoFile(null);
        setPhotoPreview(null);
        setDocFile(null);
        setDocName('');
        setFormData({
            username: '',
            password: '',
            role: 'STAFF',
            permissions: [],
            branchIds: branches.length === 1 ? [branches[0].id] : branches.filter(b => b.isDefault).map(b => b.id), // default to default branch or single branch
            fullName: '',
            phone: '',
            email: null,
            address: '',
            gender: 'Male',
            dob: '',
            joiningDate: new Date().toISOString().split('T')[0],
            documentType: 'Aadhaar',
            documentNumber: ''
        });
        setShowModal(true);
    };

    const openEditModal = (member) => {
        if (!canModifyMember(member)) return;
        setSelectedStaff(member);
        setActiveTab('account');
        setPhotoFile(null);
        setPhotoPreview(member.photoUrl || null);
        setDocFile(null);
        setDocName(member.documentUrl ? 'Uploaded Document' : '');
        setFormData({
            username: member.username,
            password: '', // blank by default
            role: member.role || 'STAFF',
            permissions: member.permissions || [],
            branchIds: (member.branchIds && member.branchIds.length > 0)
                ? member.branchIds
                : (branches.length === 1 ? [branches[0].id] : []),
            fullName: member.fullName || '',
            phone: member.phone || '',
            email: member.email || null,
            address: member.address || '',
            gender: member.gender || 'Male',
            dob: member.dob || '',
            joiningDate: member.joiningDate || '',
            documentType: member.documentType || 'Aadhaar',
            documentNumber: member.documentNumber || ''
        });
        setShowModal(true);
    };

    const closeModal = () => {
        setShowModal(false);
        setSelectedStaff(null);
        setPhotoFile(null);
        setPhotoPreview(null);
        setDocFile(null);
        setDocName('');
    };

    const handleInputChange = (field, value) => {
        setFormData(prev => ({
            ...prev,
            [field]: value
        }));
    };

    const togglePermission = (perm) => {
        setFormData(prev => {
            const current = prev.permissions;
            if (current.includes(perm)) {
                return { ...prev, permissions: current.filter(p => p !== perm) };
            } else {
                return { ...prev, permissions: [...current, perm] };
            }
        });
    };

    const toggleBranch = (branchId) => {
        setFormData(prev => {
            const current = prev.branchIds;
            if (current.includes(branchId)) {
                return { ...prev, branchIds: current.filter(id => id !== branchId) };
            } else {
                return { ...prev, branchIds: [...current, branchId] };
            }
        });
    };

    const handlePhotoChange = (e) => {
        const file = e.target.files[0];
        if (file) {
            setPhotoFile(file);
            setPhotoPreview(URL.createObjectURL(file));
        }
    };

    const handleDocChange = (e) => {
        const file = e.target.files[0];
        if (file) {
            setDocFile(file);
            setDocName(file.name);
        }
    };

    const handleSaveStaff = async (e) => {
        e.preventDefault();
        
        const trimmedUsername = (formData.username || '').trim();
        // Legacy usernames may not satisfy the new rule; validate only when new or changed.
        const usernameChanged = !selectedStaff || trimmedUsername !== (selectedStaff.username || '').trim();
        if (usernameChanged && (trimmedUsername.length < 3 || trimmedUsername.length > 50 || /[@\s]/.test(trimmedUsername))) {
            showToast("Use 3 to 50 characters without '@' or spaces.", "error");
            return;
        }

        if (!selectedStaff && !formData.password) {
            showToast("Password is required for new staff members", "error");
            return;
        }

        setIsSubmitting(true);
        try {
            let response;
            const assignedRole = currentUser?.role === 'MANAGER' ? 'STAFF' : formData.role;
            // Clean payload
            const payload = {
                ...formData,
                role: assignedRole,
                email: formData.email && formData.email.trim() ? formData.email.trim() : null,
            };
            if (!payload.password) delete payload.password; // don't send empty pwd on update
            if (!usernameChanged) {
                delete payload.username; // unchanged legacy usernames must not hit the strict validator
            } else {
                payload.username = trimmedUsername;
            }

            if (selectedStaff) {
                response = await api.put(`/api/staff/${selectedStaff.id}`, payload);
            } else {
                response = await api.post('/api/staff', payload);
            }

            if (response.ok) {
                const savedUser = response.data;
                
                // Upload files if selected
                if (photoFile) {
                    await api.uploadFile(`/api/staff/${savedUser.id}/photo`, photoFile);
                }
                if (docFile) {
                    await api.uploadFile(`/api/staff/${savedUser.id}/document`, docFile);
                }

                clearSettingsCache();
                showToast(selectedStaff ? "Staff details updated" : "Staff created successfully", "success");
                fetchStaff();
                closeModal();
            } else {
                showToast(
                    api.extractErrorMessage(
                        response.data,
                        response.status === 409 ? "Username or email already taken" : "Failed to save staff member"
                    ),
                    "error"
                );
            }
        } catch (error) {
            console.error("Save error:", error);
            showToast(error.message || "An error occurred", "error");
        } finally {
            setIsSubmitting(false);
        }
    };

    const handleDeleteStaff = (id, name) => {
        const isArchived = viewMode === 'archived';
        setConfirmModal({
            isOpen: true,
            title: isArchived ? "Permanently Delete Staff" : "Deactivate Staff Member",
            message: isArchived 
                ? `Are you sure you want to permanently delete staff member "${name}"? This action cannot be undone.`
                : `Are you sure you want to deactivate staff member "${name}"?`,
            action: async () => {
                try {
                    const response = await api.delete(`/api/staff/${id}`);
                    if (response.ok) {
                        clearSettingsCache();
                        showToast(isArchived ? "Staff member permanently deleted" : "Staff member archived", "success");
                        fetchStaff();
                        setSelectedIds(prev => prev.filter(item => item !== id));
                    } else {
                        showToast(api.extractErrorMessage(response.data, "Failed to delete staff member"), "error");
                    }
                } catch (error) {
                    showToast(error.message, "error");
                }
            }
        });
    };

    const handleRestoreStaff = (id, name) => {
        setConfirmModal({
            isOpen: true,
            title: "Restore Staff Member",
            message: `Are you sure you want to restore and reactivate staff member "${name}"?`,
            action: async () => {
                try {
                    const response = await api.post(`/api/staff/${id}/restore`);
                    if (response.ok) {
                        clearSettingsCache();
                        showToast("Staff member successfully reactivated", "success");
                        fetchStaff();
                    } else {
                        showToast(api.extractErrorMessage(response.data, "Failed to restore staff member"), "error");
                    }
                } catch (error) {
                    showToast(error.message, "error");
                }
            }
        });
    };

    const handleBulkDelete = () => {
        if (!canUseBulkDelete || selectedIds.length === 0) return;
        const isArchived = viewMode === 'archived';
        setConfirmModal({
            isOpen: true,
            title: isArchived ? "Bulk Permanently Delete Staff" : "Bulk Deactivate Staff",
            message: isArchived
                ? `Are you sure you want to permanently delete the ${selectedIds.length} selected staff members? This action cannot be undone.`
                : `Are you sure you want to deactivate the ${selectedIds.length} selected staff members?`,
            action: async () => {
                try {
                    const response = await api.post('/api/staff/bulk-delete', { ids: selectedIds });
                    if (response.ok) {
                        clearSettingsCache();
                        showToast(
                            isArchived 
                                ? `Successfully permanently deleted ${selectedIds.length} selected staff members`
                                : `Successfully archived ${selectedIds.length} selected staff members`, 
                            "success"
                        );
                        setSelectedIds([]);
                        fetchStaff();
                    } else {
                        showToast(api.extractErrorMessage(response.data, "Failed to bulk delete staff"), "error");
                    }
                } catch (error) {
                    showToast(error.message, "error");
                }
            }
        });
    };

    const toggleSelectRow = (id) => {
        const member = staff.find(s => s.id === id);
        if (!canSelectMember(member)) return;
        setSelectedIds(prev => {
            if (prev.includes(id)) {
                return prev.filter(item => item !== id);
            } else {
                return [...prev, id];
            }
        });
    };

    const toggleSelectAll = () => {
        if (!canUseBulkDelete) return;
        const selectable = getFilteredStaff().filter(canSelectMember);
        if (selectable.length === 0) {
            setSelectedIds([]);
            return;
        }
        const allSelected = selectable.every(s => selectedIds.includes(s.id));
        if (allSelected) {
            setSelectedIds([]);
        } else {
            setSelectedIds(selectable.map(s => s.id));
        }
    };

    const removeExistingPhoto = () => {
        if (!selectedStaff) return;
        setConfirmModal({
            isOpen: true,
            title: "Remove Photo",
            message: "Are you sure you want to remove this profile photo?",
            action: async () => {
                try {
                    const response = await api.delete(`/api/staff/${selectedStaff.id}/photo`);
                    if (response.ok) {
                        showToast("Profile photo removed", "success");
                        setPhotoPreview(null);
                        setPhotoFile(null);
                        fetchStaff();
                    }
                } catch (error) {
                    showToast(error.message, "error");
                }
            }
        });
    };

    const removeExistingDoc = () => {
        if (!selectedStaff) return;
        setConfirmModal({
            isOpen: true,
            title: "Remove Document",
            message: "Are you sure you want to remove this identity document?",
            action: async () => {
                try {
                    const response = await api.delete(`/api/staff/${selectedStaff.id}/document`);
                    if (response.ok) {
                        showToast("Identity document removed", "success");
                        setDocName('');
                        setDocFile(null);
                        fetchStaff();
                    }
                } catch (error) {
                    showToast(error.message, "error");
                }
            }
        });
    };

    const getFilteredStaff = () => {
        const query = searchQuery.trim().toLowerCase();
        return staff
            .filter(member => {
                // Search query matches username, fullName, phone, or email safely when null.
                const matchesQuery = !query ||
                    (member.username || '').toLowerCase().includes(query) ||
                    (member.fullName || '').toLowerCase().includes(query) ||
                    (member.phone || '').toLowerCase().includes(query) ||
                    (member.email || '').toLowerCase().includes(query);

                const matchesRole = roleFilter === 'ALL' || member.role === roleFilter;

                return matchesQuery && matchesRole;
            })
            .sort((a, b) => (b.isPrimaryOwner ? 1 : 0) - (a.isPrimaryOwner ? 1 : 0));
    };

    const filtered = getFilteredStaff();
    const selectableFiltered = filtered.filter(canSelectMember);
    const allSelectableSelected =
        selectableFiltered.length > 0 &&
        selectableFiltered.every(s => selectedIds.includes(s.id));
    const totalStaffCount = staff.length;
    const ownerCount = staff.filter(s => s.role === 'OWNER').length;
    const managerCount = staff.filter(s => s.role === 'MANAGER').length;
    const staffCount = staff.filter(s => s.role === 'STAFF').length;

    return (
        <div className="p-8 bg-background-light dark:bg-background-dark text-zinc-800 dark:text-zinc-200 min-h-screen">
            {/* Header section with Stats Card grid */}
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 mb-8">
                <div>
                    <h1 className="text-3xl font-bold flex items-center gap-3">
                        <Shield className="text-orange-500 w-8 h-8" /> Staff Management
                    </h1>
                    <p className="opacity-70 mt-1">Configure staff roles, access permissions, and profiles.</p>
                </div>
                {canAddStaff && (
                    <button
                        onClick={openAddModal}
                        className="flex items-center justify-center gap-2 bg-orange-500 hover:bg-orange-600 active:scale-[0.98] text-white px-5 py-2.5 rounded-xl font-semibold shadow-lg shadow-orange-500/20 transition-all">
                        <Plus size={20} /> Add Staff Member
                    </button>
                )}
            </div>

            {/* Premium KPI widgets */}
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-6 mb-8">
                <div className="p-6 rounded-2xl bg-white dark:bg-zinc-900/50 border border-zinc-200 dark:border-zinc-800 backdrop-blur-md flex items-center gap-4 shadow-soft" data-testid="staff-count-total">
                    <div className="w-12 h-12 rounded-xl bg-orange-500/10 text-orange-500 flex items-center justify-center font-bold text-xl">
                        {totalStaffCount}
                    </div>
                    <div>
                        <h4 className="text-sm opacity-60 font-medium">{viewMode === 'archived' ? 'Total Archived' : 'Total Staff'}</h4>
                        <p className="text-2xl font-bold">{totalStaffCount} {viewMode === 'archived' ? 'Archived' : 'Active'}</p>
                    </div>
                </div>
                <div className="p-6 rounded-2xl bg-white dark:bg-zinc-900/50 border border-zinc-200 dark:border-zinc-800 backdrop-blur-md flex items-center gap-4 shadow-soft" data-testid="staff-count-owners">
                    <div className="w-12 h-12 rounded-xl bg-amber-500/10 text-amber-500 flex items-center justify-center font-bold text-xl">
                        {ownerCount}
                    </div>
                    <div>
                        <h4 className="text-sm opacity-60 font-medium">{viewMode === 'archived' ? 'Archived Owners' : 'Owners'}</h4>
                        <p className="text-2xl font-bold">{ownerCount} {viewMode === 'archived' ? 'Archived' : 'Owners'}</p>
                    </div>
                </div>
                <div className="p-6 rounded-2xl bg-white dark:bg-zinc-900/50 border border-zinc-200 dark:border-zinc-800 backdrop-blur-md flex items-center gap-4 shadow-soft" data-testid="staff-count-managers">
                    <div className="w-12 h-12 rounded-xl bg-purple-500/10 text-purple-500 flex items-center justify-center font-bold text-xl">
                        {managerCount}
                    </div>
                    <div>
                        <h4 className="text-sm opacity-60 font-medium">{viewMode === 'archived' ? 'Archived Managers' : 'Managers'}</h4>
                        <p className="text-2xl font-bold">{managerCount} {viewMode === 'archived' ? 'Archived' : 'Admins'}</p>
                    </div>
                </div>
                <div className="p-6 rounded-2xl bg-white dark:bg-zinc-900/50 border border-zinc-200 dark:border-zinc-800 backdrop-blur-md flex items-center gap-4 shadow-soft" data-testid="staff-count-staff">
                    <div className="w-12 h-12 rounded-xl bg-blue-500/10 text-blue-500 flex items-center justify-center font-bold text-xl">
                        {staffCount}
                    </div>
                    <div>
                        <h4 className="text-sm opacity-60 font-medium">{viewMode === 'archived' ? 'Archived Standard' : 'Standard Staff'}</h4>
                        <p className="text-2xl font-bold">{staffCount} {viewMode === 'archived' ? 'Archived' : 'Users'}</p>
                    </div>
                </div>
            </div>

            {/* View Mode Tabs */}
            <div className="flex border-b border-zinc-200 dark:border-zinc-800 mb-6">
                <button
                    onClick={() => {
                        setViewMode('active');
                        setSelectedIds([]);
                        setSearchQuery('');
                        setRoleFilter('ALL');
                    }}
                    className={`pb-3 px-6 text-sm font-semibold transition-all relative ${
                        viewMode === 'active'
                            ? 'text-orange-500 border-b-2 border-orange-500'
                            : 'text-zinc-400 hover:text-zinc-650 dark:hover:text-zinc-300'
                    }`}
                >
                    Active Staff
                </button>
                <button
                    onClick={() => {
                        setViewMode('archived');
                        setSelectedIds([]);
                        setSearchQuery('');
                        setRoleFilter('ALL');
                    }}
                    className={`pb-3 px-6 text-sm font-semibold transition-all relative ${
                        viewMode === 'archived'
                            ? 'text-orange-500 border-b-2 border-orange-500'
                            : 'text-zinc-400 hover:text-zinc-650 dark:hover:text-zinc-300'
                    }`}
                >
                    Archived Records
                </button>
            </div>

            {/* Filters and Toolbar */}
            <div className="flex flex-col md:flex-row gap-4 items-center justify-between mb-6 p-4 rounded-xl bg-white dark:bg-zinc-900/30 border border-zinc-200 dark:border-zinc-800 shadow-soft">
                <div className="relative w-full md:w-80">
                    <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-zinc-400 dark:text-zinc-500 w-4 h-4" />
                    <input
                        type="text"
                        placeholder="Search name, user, phone..."
                        value={searchQuery}
                        onChange={e => setSearchQuery(e.target.value)}
                        className="w-full pl-10 pr-4 py-2 rounded-xl bg-zinc-50 dark:bg-zinc-950/40 border border-zinc-200 dark:border-zinc-800 focus:bg-white dark:focus:bg-zinc-900 focus:border-orange-500/60 focus:outline-none text-sm text-zinc-800 dark:text-zinc-200 transition-all"
                    />
                </div>
                
                <div className="flex items-center gap-4 w-full md:w-auto justify-end">
                    <span className="text-xs opacity-60 whitespace-nowrap">Filter Role:</span>
                    <select
                        value={roleFilter}
                        onChange={e => setRoleFilter(e.target.value)}
                        className="p-2.5 py-2 rounded-xl bg-zinc-50 dark:bg-zinc-950/40 border border-zinc-200 dark:border-zinc-800 focus:outline-none text-sm text-zinc-800 dark:text-zinc-200 shadow-sm shrink-0"
                    >
                        <option value="ALL">All Roles</option>
                        <option value="OWNER">Owner</option>
                        <option value="MANAGER">Manager</option>
                        <option value="STAFF">Staff</option>
                    </select>

                    {canUseBulkDelete && selectedIds.length > 0 && (
                        <button
                            onClick={handleBulkDelete}
                            className="flex items-center gap-2 whitespace-nowrap shrink-0 bg-red-500/10 hover:bg-red-500/20 active:scale-95 text-red-500 px-4 py-2 rounded-xl text-sm transition-all border border-red-500/20 shadow-sm"
                        >
                            <Trash2 size={16} /> {viewMode === 'archived' ? 'Permanently Delete' : 'Deactivate'} ({selectedIds.length})
                        </button>
                    )}
                </div>
            </div>

            {/* Main Table */}
            {loading ? (
                <div className="flex justify-center p-12"><Loader2 className="animate-spin text-orange-500 w-8 h-8" /></div>
            ) : (
                <div className="rounded-2xl overflow-hidden border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950/20 shadow-soft overflow-x-auto">
                    <table className="w-full text-left border-collapse min-w-[900px]">
                        <thead>
                            <tr className="bg-zinc-50 dark:bg-zinc-900/60 text-zinc-500 dark:text-zinc-400 text-xs uppercase font-semibold border-b border-zinc-200 dark:border-zinc-800">
                                {canUseBulkDelete && (
                                    <th className="p-4 w-12 text-center">
                                        {selectableFiltered.length > 0 && (
                                            <button 
                                                onClick={toggleSelectAll} 
                                                aria-label="Select all staff"
                                                className="text-zinc-400 dark:text-zinc-500 hover:text-zinc-600 dark:hover:text-zinc-300 transition-colors">
                                                {allSelectableSelected ? (
                                                    <CheckSquare size={18} className="text-orange-500" />
                                                ) : (
                                                    <Square size={18} />
                                                )}
                                            </button>
                                        )}
                                    </th>
                                )}
                                <th className="p-4">Staff Member</th>
                                <th className="p-4">Role</th>
                                <th className="p-4">Contact Info</th>
                                <th className="p-4">Branch Access</th>
                                <th className="p-4">Authorized Document</th>
                                <th className="p-4 text-center">Actions</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-zinc-100 dark:divide-zinc-900 text-sm">
                            {filtered.map((user) => {
                                const allowedBranches = branches.filter(b => (user.branchIds || []).includes(b.id));
                                const rowSelectable = canSelectMember(user);
                                const rowEditable = canModifyMember(user);
                                const rowArchivable = canArchiveMember(user);
                                const rowRestorable = canRestoreMember(user);
                                const rowPermanentDeletable = canPermanentDeleteMember(user);
                                return (
                                    <tr
                                        key={user.id}
                                        data-testid={user.isPrimaryOwner ? 'staff-primary-owner-row' : `staff-row-${user.username}`}
                                        className="hover:bg-zinc-50 dark:hover:bg-zinc-900/10 transition-all"
                                    >
                                        {/* Selection Checkbox */}
                                        {canUseBulkDelete && (
                                            <td className="p-4 text-center">
                                                {rowSelectable && (
                                                    <button 
                                                        onClick={() => toggleSelectRow(user.id)}
                                                        aria-label={`Select ${user.username}`}
                                                        className="text-zinc-400 dark:text-zinc-600 hover:text-zinc-650 dark:hover:text-zinc-400 transition-colors">
                                                        {selectedIds.includes(user.id) ? (
                                                            <CheckSquare size={18} className="text-orange-500" />
                                                        ) : (
                                                            <Square size={18} />
                                                        )}
                                                    </button>
                                                )}
                                            </td>
                                        )}
                                        {/* Username, Photo and Full Name */}
                                        <td className="p-4 font-medium">
                                            <div className="flex items-center gap-3">
                                                {user.photoUrl ? (
                                                    <img 
                                                        src={user.photoUrl} 
                                                        alt={user.fullName || user.username}
                                                        className="w-10 h-10 rounded-xl object-cover ring-2 ring-zinc-200 dark:ring-zinc-800"
                                                    />
                                                ) : (
                                                    <div className="w-10 h-10 rounded-xl bg-orange-500/10 text-orange-500 flex items-center justify-center font-bold">
                                                        {user.fullName ? user.fullName.charAt(0).toUpperCase() : (user.username ? user.username.charAt(0).toUpperCase() : 'O')}
                                                    </div>
                                                )}
                                                <div>
                                                    <p className="font-semibold leading-tight text-zinc-900 dark:text-white">
                                                        {user.isPrimaryOwner ? (user.fullName || 'Primary Owner') : (user.fullName || 'No Name Set')}
                                                    </p>
                                                    <p className="text-xs text-zinc-400 dark:text-zinc-500 mt-0.5">@{user.username}</p>
                                                </div>
                                            </div>
                                        </td>
                                        {/* Role Pill */}
                                        <td className="p-4">
                                            {user.isPrimaryOwner ? (
                                                <span
                                                    data-testid="primary-owner-badge"
                                                    className="px-2.5 py-1 rounded-lg text-xs font-bold inline-flex items-center gap-1 bg-orange-500/10 text-orange-600 dark:text-orange-400 border border-orange-500/20"
                                                >
                                                    <Shield size={10} />
                                                    Owner
                                                </span>
                                            ) : (
                                                <span className={`px-2.5 py-1 rounded-lg text-xs font-bold uppercase inline-flex items-center gap-1 ${
                                                    user.role === 'OWNER' ? 'bg-purple-500/10 text-purple-400 border border-purple-500/20' :
                                                    user.role === 'MANAGER' ? 'bg-blue-500/10 text-blue-400 border border-blue-500/20' :
                                                    'bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 border border-zinc-200 dark:border-zinc-700'
                                                }`}>
                                                    <Shield size={10} />
                                                    {user.role}
                                                </span>
                                            )}
                                        </td>
                                        {/* Phone/Email */}
                                        <td className="p-4">
                                            <div className="space-y-0.5 text-xs">
                                                {user.phone && <p className="flex items-center gap-1 opacity-80"><Phone size={12} className="opacity-65" /> {user.phone}</p>}
                                                {user.email && <p className="flex items-center gap-1 opacity-80"><Mail size={12} className="opacity-65" /> {user.email}</p>}
                                                {!user.phone && !user.email && <span className="opacity-40 italic">No contact added</span>}
                                            </div>
                                        </td>
                                        {/* Branch Access */}
                                        <td className="p-4">
                                            <div className="flex flex-wrap gap-1 max-w-[200px]">
                                                {allowedBranches.length > 0 ? (
                                                    allowedBranches.map(b => (
                                                        <span key={b.id} className="text-[10px] bg-zinc-100 dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 text-zinc-600 dark:text-zinc-300 px-2 py-0.5 rounded font-medium">
                                                            {b.displayName || b.name}
                                                        </span>
                                                    ))
                                                ) : (
                                                    <span className="text-xs opacity-40 italic">No branch access</span>
                                                )}
                                            </div>
                                        </td>
                                        {/* Identity Document Details */}
                                        <td className="p-4">
                                            {user.documentType && user.documentNumber ? (
                                                <div className="flex items-center gap-2">
                                                    <div className="text-xs">
                                                        <p className="font-semibold text-zinc-800 dark:text-zinc-300">{user.documentType}</p>
                                                        <p className="text-zinc-400 dark:text-zinc-500 font-mono text-[10px]">{user.documentNumber}</p>
                                                    </div>
                                                    {user.documentUrl && (
                                                        <a 
                                                            href={user.documentUrl} 
                                                            target="_blank" 
                                                            rel="noopener noreferrer"
                                                            className="p-1.5 hover:bg-zinc-105 dark:hover:bg-zinc-800 rounded-lg text-orange-500 hover:text-orange-400 transition-colors"
                                                            title="View Document"
                                                        >
                                                            <FileDown size={16} />
                                                        </a>
                                                    )}
                                                </div>
                                            ) : (
                                                <span className="opacity-40 italic text-xs">No ID submitted</span>
                                            )}
                                        </td>
                                        {/* Action buttons */}
                                        <td className="p-4 text-center">
                                            <div className="flex items-center justify-center gap-2">
                                                {user.isPrimaryOwner ? (
                                                    isPrimaryOwner ? (
                                                        <button
                                                            type="button"
                                                            onClick={() => onNavigate?.('MyAccount')}
                                                            className="px-3 py-1.5 rounded-lg bg-primary/10 text-primary hover:bg-primary/20 text-xs font-semibold transition-colors cursor-pointer"
                                                        >
                                                            My Account
                                                        </button>
                                                    ) : null
                                                ) : viewMode === 'archived' ? (
                                                    <>
                                                        {rowRestorable && (
                                                            <button
                                                                onClick={() => handleRestoreStaff(user.id, user.fullName || user.username)}
                                                                className="p-2 hover:bg-green-500/10 text-zinc-400 hover:text-green-500 rounded-lg transition-colors"
                                                                title="Restore staff member"
                                                                aria-label={`Restore ${user.username}`}
                                                            >
                                                                <RotateCcw size={16} />
                                                            </button>
                                                        )}
                                                        {rowPermanentDeletable && (
                                                            <button
                                                                onClick={() => handleDeleteStaff(user.id, user.fullName || user.username)}
                                                                className="p-2 hover:bg-red-500/10 text-zinc-400 hover:text-red-500 rounded-lg transition-colors"
                                                                title="Permanently delete staff"
                                                                aria-label={`Delete ${user.username}`}
                                                            >
                                                                <Trash2 size={16} />
                                                            </button>
                                                        )}
                                                    </>
                                                ) : (
                                                    <>
                                                        {rowEditable && (
                                                            <button
                                                                onClick={() => openEditModal(user)}
                                                                className="p-2 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-zinc-400 hover:text-zinc-900 dark:hover:text-white rounded-lg transition-colors"
                                                                title="Edit profile"
                                                                aria-label={`Edit ${user.username}`}
                                                            >
                                                                <Pencil size={16} />
                                                            </button>
                                                        )}
                                                        {rowArchivable && (
                                                            <button
                                                                onClick={() => handleDeleteStaff(user.id, user.fullName || user.username)}
                                                                className="p-2 hover:bg-red-500/10 text-zinc-400 hover:text-red-500 rounded-lg transition-colors"
                                                                title="Deactivate staff"
                                                                aria-label={`Archive ${user.username}`}
                                                            >
                                                                <Trash2 size={16} />
                                                            </button>
                                                        )}
                                                    </>
                                                )}
                                            </div>
                                        </td>
                                    </tr>
                                );
                            })}
                            {filtered.length === 0 && (
                                <tr>
                                    <td colSpan={canUseBulkDelete ? 7 : 6} className="p-12 text-center opacity-50">
                                        <div className="flex flex-col items-center justify-center gap-2 w-full">
                                            <Info className="text-zinc-400 dark:text-zinc-500 w-8 h-8" />
                                            <p>No staff members found matching filters.</p>
                                        </div>
                                    </td>
                                </tr>
                            )}
                        </tbody>
                    </table>
                </div>
            )}

            {/* Split Form Modal Drawer (Add/Edit) */}
            {showModal && (
                <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center backdrop-blur-md p-4 transition-all">
                    <form 
                        autoComplete="off" 
                        onSubmit={handleSaveStaff} 
                        className="w-full max-w-4xl h-[620px] rounded-2xl shadow-2xl flex flex-col md:flex-row overflow-hidden bg-white dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 text-zinc-800 dark:text-white animate-in fade-in duration-200"
                    >
                        {/* Sidebar Tabs */}
                        <div className="w-full md:w-64 bg-zinc-50 dark:bg-zinc-900 border-r border-zinc-200 dark:border-zinc-800 p-6 flex flex-col justify-between">
                            <div>
                                <div className="flex justify-between items-center mb-6 md:mb-8">
                                    <h3 className="font-bold text-lg text-orange-500">
                                        {selectedStaff ? 'Edit Staff Profile' : 'New Staff Setup'}
                                    </h3>
                                    <button 
                                        type="button" 
                                        onClick={closeModal} 
                                        className="md:hidden text-zinc-400 dark:text-zinc-500 hover:text-zinc-900 dark:hover:text-white">
                                        <X size={20} />
                                    </button>
                                </div>

                                <nav className="space-y-1.5">
                                    <button
                                        type="button"
                                        onClick={() => setActiveTab('account')}
                                        className={`w-full flex items-center gap-3 px-4 py-2.5 rounded-xl text-sm font-semibold transition-all ${
                                            activeTab === 'account' 
                                            ? 'bg-orange-500 text-white shadow-lg shadow-orange-500/10' 
                                            : 'text-zinc-500 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800/50 hover:text-zinc-800 dark:hover:text-white'
                                        }`}>
                                        <Shield size={16} /> Account Security
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => setActiveTab('personal')}
                                        className={`w-full flex items-center gap-3 px-4 py-2.5 rounded-xl text-sm font-semibold transition-all ${
                                            activeTab === 'personal' 
                                            ? 'bg-orange-500 text-white shadow-lg shadow-orange-500/10' 
                                            : 'text-zinc-500 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800/50 hover:text-zinc-800 dark:hover:text-white'
                                        }`}>
                                        <User size={16} /> Personal Details
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => setActiveTab('document')}
                                        className={`w-full flex items-center gap-3 px-4 py-2.5 rounded-xl text-sm font-semibold transition-all ${
                                            activeTab === 'document' 
                                            ? 'bg-orange-500 text-white shadow-lg shadow-orange-500/10' 
                                            : 'text-zinc-500 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800/50 hover:text-zinc-800 dark:hover:text-white'
                                        }`}>
                                        <FileText size={16} /> Identity Document
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => setActiveTab('photo')}
                                        className={`w-full flex items-center gap-3 px-4 py-2.5 rounded-xl text-sm font-semibold transition-all ${
                                            activeTab === 'photo' 
                                            ? 'bg-orange-500 text-white shadow-lg shadow-orange-500/10' 
                                            : 'text-zinc-500 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-800/50 hover:text-zinc-800 dark:hover:text-white'
                                        }`}>
                                        <Upload size={16} /> Profile Photo
                                    </button>
                                </nav>
                            </div>

                            {/* Modal close for desktop */}
                            <button
                                type="button"
                                onClick={closeModal}
                                className="hidden md:flex items-center justify-center gap-2 border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 py-2 rounded-xl text-xs font-semibold text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white transition-all">
                                <X size={14} /> Close Editor
                            </button>
                        </div>

                        {/* Form Panel View */}
                        <div className="flex-1 flex flex-col justify-between overflow-y-auto">
                            <div className="p-6 md:p-8 space-y-6">
                                {/* TAB 1: ACCOUNT & SECURITY */}
                                {activeTab === 'account' && (
                                    <div className="space-y-6 animate-in slide-in-from-right duration-200">
                                        <h4 className="text-lg font-bold border-b border-zinc-200 dark:border-zinc-800 pb-2 text-zinc-900 dark:text-white">Credentials & Access Roles</h4>
                                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                            <div>
                                                <label className="block text-xs font-semibold uppercase opacity-60 mb-1.5">Username (Login ID)</label>
                                                <input
                                                    required
                                                    type="text"
                                                    disabled={Boolean(selectedStaff && !canModifyMember(selectedStaff))}
                                                    value={formData.username}
                                                    onChange={e => handleInputChange('username', e.target.value)}
                                                    className="w-full p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-zinc-850 dark:text-white focus:border-orange-500/60 focus:bg-white dark:focus:bg-zinc-900 focus:outline-none text-sm disabled:opacity-50"
                                                    placeholder="Enter username"
                                                />
                                                {formData.username && /[@\s]/.test(formData.username) && (
                                                    <p className="text-xs text-red-500 mt-1">Use 3 to 50 characters without '@' or spaces.</p>
                                                )}
                                            </div>
                                            <div>
                                                <label className="block text-xs font-semibold uppercase opacity-60 mb-1.5">
                                                    Password {selectedStaff && <span className="text-[10px] text-zinc-550">(Leave blank to keep same)</span>}
                                                </label>
                                                <input
                                                    type="password"
                                                    required={!selectedStaff}
                                                    value={formData.password}
                                                    onChange={e => handleInputChange('password', e.target.value)}
                                                    className="w-full p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-zinc-850 dark:text-white focus:border-orange-500/60 focus:bg-white dark:focus:bg-zinc-900 focus:outline-none text-sm"
                                                    placeholder="••••••••"
                                                />
                                            </div>
                                            <div>
                                                <label className="block text-xs font-semibold uppercase opacity-60 mb-1.5">System Access Role</label>
                                                <select
                                                    disabled={Boolean(selectedStaff && isOwnRow(selectedStaff)) || currentUser?.role === 'MANAGER'}
                                                    value={formData.role === 'OWNER' ? 'OWNER' : currentUser?.role === 'MANAGER' ? 'STAFF' : formData.role}
                                                    onChange={e => handleInputChange('role', e.target.value)}
                                                    className="w-full p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-zinc-850 dark:text-white focus:border-orange-500/60 focus:outline-none text-sm disabled:opacity-50"
                                                >
                                                    <option value="STAFF">Standard Staff</option>
                                                    {currentUser?.role === 'OWNER' && (
                                                        <option value="MANAGER">Manager (Admin privileges)</option>
                                                    )}
                                                    {(isPrimaryOwner || formData.role === 'OWNER') && (
                                                        <option value="OWNER">Co-Owner (Full control)</option>
                                                    )}
                                                </select>
                                            </div>
                                        </div>

                                        {/* Branch access checkboxes */}
                                        <div>
                                            <label className="block text-xs font-semibold uppercase opacity-60 mb-2">Granted Branch Access</label>
                                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 border border-zinc-200 dark:border-zinc-800 p-3.5 rounded-xl bg-zinc-50 dark:bg-zinc-900/40 text-zinc-700 dark:text-zinc-300">
                                                {branches.map(b => (
                                                    <label key={b.id} className="flex items-center gap-2 text-sm select-none cursor-pointer">
                                                        <input
                                                            type="checkbox"
                                                            checked={formData.branchIds.includes(b.id)}
                                                            onChange={() => toggleBranch(b.id)}
                                                            className="rounded border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-850 accent-orange-500 w-4 h-4"
                                                        />
                                                        <span>{b.gymName || b.displayName || b.name || "Default Branch"} {b.isDefault && <span className="text-[10px] text-orange-500">(Default)</span>}</span>
                                                    </label>
                                                ))}
                                                {branches.length === 0 && <p className="text-xs opacity-50 italic">No branch records found.</p>}
                                            </div>
                                        </div>
                                    </div>
                                )}

                                {/* TAB 2: PERSONAL INFORMATION */}
                                {activeTab === 'personal' && (
                                    <div className="space-y-6 animate-in slide-in-from-right duration-200">
                                        <h4 className="text-lg font-bold border-b border-zinc-200 dark:border-zinc-800 pb-2 text-zinc-900 dark:text-white">Personal Profiles</h4>
                                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                            <div>
                                                <label className="block text-xs font-semibold uppercase opacity-60 mb-1.5">Full Name</label>
                                                <input
                                                    type="text"
                                                    value={formData.fullName}
                                                    onChange={e => handleInputChange('fullName', e.target.value)}
                                                    className="w-full p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-zinc-850 dark:text-white focus:border-orange-500/60 focus:bg-white dark:focus:bg-zinc-900 focus:outline-none text-sm"
                                                    placeholder="Enter full name"
                                                />
                                            </div>
                                            <div>
                                                <label className="block text-xs font-semibold uppercase opacity-60 mb-1.5">Phone Number</label>
                                                <input
                                                    type="text"
                                                    value={formData.phone}
                                                    onChange={e => handleInputChange('phone', e.target.value)}
                                                    className="w-full p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-zinc-850 dark:text-white focus:border-orange-500/60 focus:bg-white dark:focus:bg-zinc-900 focus:outline-none text-sm"
                                                    placeholder="+91 XXXXX XXXXX"
                                                />
                                            </div>
                                            <div>
                                                <label className="block text-xs font-semibold uppercase opacity-60 mb-1.5">Email Address</label>
                                                <input
                                                    type="email"
                                                    value={formData.email || ''}
                                                    onChange={e => handleInputChange('email', e.target.value.trim() ? e.target.value : null)}
                                                    className="w-full p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-zinc-850 dark:text-white focus:border-orange-500/60 focus:bg-white dark:focus:bg-zinc-900 focus:outline-none text-sm"
                                                    placeholder="email@example.com"
                                                />
                                            </div>
                                            <div>
                                                <label className="block text-xs font-semibold uppercase opacity-60 mb-1.5">Gender</label>
                                                <select
                                                    value={formData.gender}
                                                    onChange={e => handleInputChange('gender', e.target.value)}
                                                    className="w-full p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-zinc-850 dark:text-white focus:border-orange-500/60 focus:outline-none text-sm"
                                                >
                                                    <option value="Male">Male</option>
                                                    <option value="Female">Female</option>
                                                    <option value="Other">Other</option>
                                                </select>
                                            </div>
                                            <div>
                                                <label className="block text-xs font-semibold uppercase opacity-60 mb-1.5">Date of Birth</label>
                                                <input
                                                    type="date"
                                                    value={formData.dob}
                                                    onChange={e => handleInputChange('dob', e.target.value)}
                                                    className="w-full p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-zinc-850 dark:text-white focus:border-orange-500/60 focus:bg-white dark:focus:bg-zinc-900 focus:outline-none text-sm font-sans"
                                                />
                                            </div>
                                            <div>
                                                <label className="block text-xs font-semibold uppercase opacity-60 mb-1.5">Date of Joining</label>
                                                <input
                                                    type="date"
                                                    value={formData.joiningDate}
                                                    onChange={e => handleInputChange('joiningDate', e.target.value)}
                                                    className="w-full p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-zinc-850 dark:text-white focus:border-orange-500/60 focus:bg-white dark:focus:bg-zinc-900 focus:outline-none text-sm font-sans"
                                                />
                                            </div>
                                        </div>
                                        <div>
                                            <label className="block text-xs font-semibold uppercase opacity-60 mb-1.5">Residential Address</label>
                                            <textarea
                                                rows="2"
                                                value={formData.address}
                                                onChange={e => handleInputChange('address', e.target.value)}
                                                className="w-full p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-zinc-850 dark:text-white focus:border-orange-500/60 focus:bg-white dark:focus:bg-zinc-900 focus:outline-none text-sm"
                                                placeholder="Street address, city, state"
                                            />
                                        </div>
                                    </div>
                                )}

                                {/* TAB 3: AUTHORIZED IDENTITY DOCUMENT */}
                                {activeTab === 'document' && (
                                    <div className="space-y-6 animate-in slide-in-from-right duration-200">
                                        <h4 className="text-lg font-bold border-b border-zinc-200 dark:border-zinc-800 pb-2 text-zinc-900 dark:text-white">Identity Verification Document</h4>
                                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                            <div>
                                                <label className="block text-xs font-semibold uppercase opacity-60 mb-1.5">Document Type</label>
                                                <select
                                                    value={formData.documentType}
                                                    onChange={e => handleInputChange('documentType', e.target.value)}
                                                    className="w-full p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-zinc-850 dark:text-white focus:border-orange-500/60 focus:outline-none text-sm"
                                                >
                                                    <option value="Aadhaar">Aadhaar Card</option>
                                                    <option value="PAN">PAN Card</option>
                                                    <option value="Voter ID">Voter ID</option>
                                                    <option value="Passport">Passport</option>
                                                </select>
                                            </div>
                                            <div>
                                                <label className="block text-xs font-semibold uppercase opacity-60 mb-1.5">Document Number</label>
                                                <input
                                                    type="text"
                                                    value={formData.documentNumber}
                                                    onChange={e => handleInputChange('documentNumber', e.target.value)}
                                                    className="w-full p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-zinc-850 dark:text-white focus:border-orange-500/60 focus:bg-white dark:focus:bg-zinc-900 focus:outline-none text-sm font-mono"
                                                    placeholder="XXXX XXXX XXXX"
                                                />
                                            </div>
                                        </div>

                                        {/* File upload trigger */}
                                        <div className="border-2 border-dashed border-zinc-300 dark:border-zinc-800 p-6 rounded-2xl flex flex-col items-center justify-center gap-3 bg-zinc-50 dark:bg-zinc-900/10">
                                            <FileText className="text-zinc-400 dark:text-zinc-600 w-10 h-10" />
                                            <div className="text-center">
                                                <p className="text-sm font-semibold">Upload ID Proof copy</p>
                                                <p className="text-xs opacity-50 mt-1">PDF, JPG, PNG formats supported. Max 10MB.</p>
                                            </div>

                                            {docName ? (
                                                <div className="flex items-center gap-3 bg-zinc-100 dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 px-3.5 py-1.5 rounded-xl">
                                                    <span className="text-xs font-medium text-orange-500 font-mono truncate max-w-[200px]">{docName}</span>
                                                    <button 
                                                        type="button" 
                                                        onClick={() => {
                                                            setDocFile(null);
                                                            setDocName('');
                                                            if (selectedStaff && selectedStaff.documentUrl) removeExistingDoc();
                                                        }}
                                                        className="text-zinc-400 hover:text-red-500">
                                                        <X size={14} />
                                                    </button>
                                                </div>
                                            ) : (
                                                <label className="bg-zinc-100 hover:bg-zinc-200 dark:bg-zinc-800 dark:hover:bg-zinc-700 active:scale-95 text-zinc-700 dark:text-zinc-300 text-xs px-4 py-2 rounded-xl font-semibold cursor-pointer transition-all border border-zinc-250 dark:border-zinc-750">
                                                    Choose Document File
                                                    <input 
                                                        type="file" 
                                                        accept="application/pdf,image/*" 
                                                        className="hidden" 
                                                        onChange={handleDocChange}
                                                    />
                                                </label>
                                            )}

                                            {selectedStaff?.documentUrl && !docFile && (
                                                <a 
                                                    href={selectedStaff.documentUrl} 
                                                    target="_blank" 
                                                    rel="noopener noreferrer"
                                                    className="flex items-center gap-1.5 text-xs text-orange-500 hover:underline">
                                                    <Eye size={12} /> View Existing Document Copy
                                                </a>
                                            )}
                                        </div>
                                    </div>
                                )}

                                {/* TAB 4: PROFILE PHOTO */}
                                {activeTab === 'photo' && (
                                    <div className="space-y-6 animate-in slide-in-from-right duration-200">
                                        <h4 className="text-lg font-bold border-b border-zinc-200 dark:border-zinc-800 pb-2 text-zinc-900 dark:text-white">Profile Avatar Picture</h4>
                                        <div className="flex flex-col items-center gap-4 py-6">
                                            <PassportPhotoPicker
                                                value={photoPreview}
                                                name={formData.fullName || formData.username}
                                                onSelect={(file) => {
                                                    setPhotoFile(file);
                                                    setPhotoPreview(URL.createObjectURL(file));
                                                }}
                                                onRemove={() => {
                                                    setPhotoPreview(null);
                                                    setPhotoFile(null);
                                                    if (selectedStaff && selectedStaff.photoUrl) removeExistingPhoto();
                                                }}
                                                testId="staff-photo-picker"
                                            />
                                        </div>
                                    </div>
                                )}
                            </div>

                            {/* Footer Submit */}
                            <div className="p-6 border-t border-zinc-100 dark:border-zinc-900 bg-zinc-50 dark:bg-zinc-950/40 flex items-center justify-between">
                                <div className="text-xs text-zinc-500">
                                    {activeTab === 'account' && <span>Provide access credentials.</span>}
                                    {activeTab === 'personal' && <span>Personal records directory.</span>}
                                    {activeTab === 'document' && <span>ID validation details.</span>}
                                    {activeTab === 'photo' && <span>Staff photo avatar.</span>}
                                </div>
                                <div className="flex gap-3 justify-end">
                                    <button 
                                        type="button" 
                                        onClick={closeModal} 
                                        className="px-4 py-2 rounded-xl hover:bg-zinc-100 dark:hover:bg-zinc-800 text-sm font-semibold text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-white transition-colors">
                                        Cancel
                                    </button>
                                    <button 
                                        disabled={isSubmitting} 
                                        type="submit" 
                                        className="px-5 py-2 bg-orange-500 text-white rounded-xl font-semibold hover:bg-orange-600 active:scale-[0.98] disabled:opacity-50 transition-all flex items-center gap-2">
                                        {isSubmitting ? (
                                            <>
                                                <Loader2 size={16} className="animate-spin" />
                                                <span>Saving...</span>
                                            </>
                                        ) : (
                                            <>
                                                <Check size={16} />
                                                <span>{selectedStaff ? 'Save Changes' : 'Create Staff'}</span>
                                            </>
                                        )}
                                    </button>
                                </div>
                            </div>
                        </div>
                    </form>
                </div>
            )}
            <ConfirmModal
                isOpen={confirmModal.isOpen}
                title={confirmModal.title}
                message={confirmModal.message}
                onClose={() => setConfirmModal({ isOpen: false, action: null, title: '', message: '' })}
                onConfirm={confirmModal.action}
            />
        </div>
    );
}
