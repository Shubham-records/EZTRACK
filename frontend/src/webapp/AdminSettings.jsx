import React, { useState, useEffect } from 'react';
import { useToast } from "@/context/ToastContext";
import { getAuthHeaders, api } from '@/lib/api';
import { Save, Settings, DollarSign, Bell, Package, FileText, Plus, Trash2, Dumbbell, Pencil, Check, Building2, MessageSquare, Upload, Image as ImageIcon, ArrowLeft } from 'lucide-react';
import AddPlanModal from './components/AddPlanModal';
import ConfirmModal from './components/ConfirmModal';
import PassportPhotoPicker from '@/components/PassportPhotoPicker';
import { prepareLogoFile } from './utils/logoImage';

const inputStyle = "w-full bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded-lg px-4 py-3 text-sm text-zinc-900 dark:text-white focus:ring-2 focus:ring-primary focus:border-transparent outline-none transition-all";
const labelStyle = "block text-xs font-bold text-zinc-500 uppercase tracking-wider mb-1";
const cardStyle = "bg-surface-light dark:bg-surface-dark p-6 rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm";

const WA_TEMPLATE_TYPES = [
    'Admission',
    'Re-Admission',
    'Renewal',
    'Protein',
    'Membership Expiring',
    'Membership Expired',
];
const EXPIRY_TEMPLATE_TYPES = new Set(['Membership Expiring', 'Membership Expired']);
const BILLING_PLACEHOLDERS = [
    '{customerName}', '{gymName}', '{total}', '{paidAmount}', '{balance}',
    '{planType}', '{planPeriod}', '{date}', '{paymentMode}', '{branchName}',
];
const EXPIRY_PLACEHOLDERS = [
    '{customerName}', '{gymName}', '{daysLeft}', '{expiryDate}', '{planType}',
];

export default function AdminSettings() {
    const { showToast } = useToast();
    const [activeTab, setActiveTab] = useState('general');
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [confirmModal, setConfirmModal] = useState({ isOpen: false, action: null, title: '', message: '' });
    const [isAddPlanModalOpen, setIsAddPlanModalOpen] = useState(false);
    const [isAddPtPlanModalOpen, setIsAddPtPlanModalOpen] = useState(false);

    const [settings, setSettings] = useState({
        // General
        currency: 'INR',
        dateFormat: 'DD/MM/YYYY',
        timezone: 'Asia/Kolkata',
        financialYearStart: 'April',
        // GST
        enableGST: false,
        memberGSTPercent: 18,
        proteinGSTPercent: 18,
        gstin: '',
        showGSTBreakup: true,
        hsnService: '99979',
        hsnGoods: '21069099',
        // Billing
        invoicePrefix: 'EZT-',
        receiptPrefix: 'RCP-',
        invoiceStartNumber: 1,
        showLogoOnInvoice: true,
        // Stock
        lowStockThreshold: 5,
        expiryWarningDays: 30,
        // Notifications
        enableWhatsAppReminders: true,
        reminderDaysBefore: 3,
        expiryRange: 30, // Default 30 days
        postExpiryGraceDays: 30, // Default 30 days
        admissionExpiryDays: 365, // Default 365 days
        readmissionDiscount: 50, // Default 50%
        // Fees
        admissionFee: 0,
        reAdmissionFee: 0,
        enablePersonalTraining: false,
    });

    const [initialSettings, setInitialSettings] = useState(null);
    const [pricingMatrix, setPricingMatrix] = useState({});
    const [initialPricingMatrix, setInitialPricingMatrix] = useState({});

    const [ptPricingMatrix, setPtPricingMatrix] = useState({});
    const [initialPtPricingMatrix, setInitialPtPricingMatrix] = useState({});

    // Terms & Conditions
    const [terms, setTerms] = useState([]);
    const [isEditingTerm, setIsEditingTerm] = useState(null);
    const [termForm, setTermForm] = useState({ text: '', appliesTo: [] });

    // Gym Details
    const [gymDetails, setGymDetails] = useState({
        gymName: '', phone: '', whatsapp: '', email: '',
        slogan: '', website: '', address: '', city: '', state: '', pincode: '',
        phoneCountryCode: '+91',
    });
    const [gymLogoPreview, setGymLogoPreview] = useState(null);
    const [gymLogoFile, setGymLogoFile] = useState(null);
    const [savingGymDetails, setSavingGymDetails] = useState(false);

    // Branch Management
    const [branches, setBranches] = useState([]);
    const [selectedBranch, setSelectedBranch] = useState(null);
    const [isAddingBranch, setIsAddingBranch] = useState(false);
    const [branchForm, setBranchForm] = useState({
        gymName: '', phone: '', whatsapp: '', email: '',
        slogan: '', website: '', address: '', city: '', state: '', pincode: '',
        phoneCountryCode: '+91', isActive: true,
        authorizedSignatory: '', signatureImage: ''
    });
    const [branchLogoPreview, setBranchLogoPreview] = useState(null);
    const [branchLogoFile, setBranchLogoFile] = useState(null);
    const [savingBranch, setSavingBranch] = useState(false);


    // WhatsApp Templates
    const [waTemplates, setWaTemplates] = useState([]);
    const [activeTemplateType, setActiveTemplateType] = useState('Admission');
    const [editingTemplate, setEditingTemplate] = useState('');
    const [savingTemplate, setSavingTemplate] = useState(false);
    const [templatePreview, setTemplatePreview] = useState('');

    const tabs = [
        { id: 'gymDetails', label: 'Branch Details', icon: Building2 },
        { id: 'general', label: 'General', icon: Settings },
        { id: 'gst', label: 'GST & Tax', icon: FileText },
        { id: 'pricing', label: 'Member Pricing', icon: DollarSign },
        { id: 'ptPricing', label: 'PT Pricing', icon: Dumbbell },
        { id: 'stock', label: 'Stock Settings', icon: Package },
        { id: 'notifications', label: 'Notifications', icon: Bell },
        { id: 'terms', label: 'Terms & Conditions', icon: FileText },
        { id: 'whatsapp', label: 'WhatsApp', icon: MessageSquare },
    ];

    useEffect(() => {
        fetchSettings();
        fetchPricingMatrix();
        fetchPtPricingMatrix();
        fetchTerms();
        fetchGymDetails();
        fetchBranches();
        fetchWaTemplates();
    }, []);

    const fetchSettings = async () => {
        try {
            const res = await api.get('/api/settings');
            if (res.ok) {
                const data = res.data;
                setSettings(prev => {
                    const next = { ...prev, ...data };
                    setInitialSettings(next);
                    return next;
                });
            }
        } catch (e) {
            showToast('Failed to load settings', 'error');
        } finally {
            setLoading(false);
        }
    };

    const fetchPricingMatrix = async () => {
        try {
            const res = await api.get('/api/settings/pricing/member-matrix');
            if (res.ok) {
                const data = res.data;
                setPricingMatrix(data);
                setInitialPricingMatrix(data);
            }
        } catch (e) {
            console.error('Failed to load pricing matrix', e);
        }
    };

    const fetchPtPricingMatrix = async () => {
        try {
            const res = await api.get('/api/settings/pricing/pt-matrix');
            if (res.ok) {
                const data = res.data;
                setPtPricingMatrix(data);
                setInitialPtPricingMatrix(data);
            }
        } catch (e) {
            console.error('Failed to load PT pricing matrix', e);
        }
    };

    const fetchTerms = async () => {
        try {
            const res = await api.get('/api/terms');
            if (res.ok) setTerms(res.data);
        } catch (e) {
            console.error('Failed to load terms', e);
        }
    };

    const fetchProteinDefaults = async () => {
        // deprecated: protein defaults managed per-supplement now
    };

    // ---- Gym Details ----
    const fetchGymDetails = async () => {
        try {
            const res = await api.get('/api/branch-details?include_logo=true');
            if (res.ok) {
                const data = res.data;
                setGymDetails({
                    gymName: data.gymName || '',
                    phone: data.phone || '',
                    whatsapp: data.whatsapp || '',
                    email: data.email || '',
                    slogan: data.slogan || '',
                    website: data.website || '',
                    address: data.address || '',
                    city: data.city || '',
                    state: data.state || '',
                    pincode: data.pincode || '',
                    phoneCountryCode: data.phoneCountryCode || '+91',
                });
                if (data.hasLogo && data.logoUrl) {
                    setGymLogoPreview(data.logoUrl);
                }
            }
        } catch (e) {
            console.error('Failed to load gym details', e);
        }
    };

    const handleGymDetailsChange = (e) => {
        setGymDetails(prev => ({ ...prev, [e.target.name]: e.target.value }));
    };

    const handleLogoSelect = (e) => {
        const file = e.target.files[0];
        if (!file) return;
        if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
            showToast('Only PNG, JPEG, or WebP images are allowed', 'error');
            return;
        }
        setGymLogoFile(file);
        setGymLogoPreview(URL.createObjectURL(file));
    };

    const handleDeleteLogo = async () => {
        if (gymLogoFile) {
            setGymLogoFile(null);
            // Re-fetch details to restore original saved logo if exists
            fetchGymDetails();
            showToast('Selection cleared', 'success');
            return;
        }
        try {
            const res = await api.delete('/api/branch-details/logo');
            if (res.ok) {
                setGymLogoPreview(null);
                showToast('Logo deleted successfully', 'success');
            } else {
                showToast('Failed to delete logo', 'error');
            }
        } catch (e) {
            showToast('Failed to delete logo', 'error');
        }
    };

    const handleSaveGymDetails = async () => {
        setSavingGymDetails(true);
        try {
            // Save details
            const res = await api.put('/api/branch-details', gymDetails);
            if (!res.ok) throw new Error('Failed to save');

            // Upload logo if selected
            if (gymLogoFile) {
                const logoRes = await api.uploadFile('/api/branch-details/logo', await prepareLogoFile(gymLogoFile));
                if (!logoRes.ok) throw new Error(api.extractErrorMessage(logoRes.data, logoRes.error || 'Failed to upload logo'));
                setGymLogoFile(null);
            }

            showToast('Gym details saved successfully', 'success');
        } catch (e) {
            showToast(e.message || 'Failed to save gym details', 'error');
        } finally {
            setSavingGymDetails(false);
        }
    };

    // ---- Branch Details / Management ----
    const fetchBranches = async () => {
        try {
            const res = await api.get('/api/branch-details/all?include_logo=true');
            if (res.ok) {
                setBranches(res.data || []);
            }
        } catch (e) {
            console.error('Failed to load branches', e);
        }
    };

    const handleEditBranch = (branch) => {
        setSelectedBranch(branch);
        setIsAddingBranch(false);
        setBranchForm({
            gymName: branch.gymName || '',
            phone: branch.phone || '',
            whatsapp: branch.whatsapp || '',
            email: branch.email || '',
            slogan: branch.slogan || '',
            website: branch.website || '',
            address: branch.address || '',
            city: branch.city || '',
            state: branch.state || '',
            pincode: branch.pincode || '',
            phoneCountryCode: branch.phoneCountryCode || '+91',
            isActive: branch.isActive !== false,
            authorizedSignatory: branch.authorizedSignatory || '',
            signatureImage: branch.signatureImage || ''
        });
        setBranchLogoPreview(branch.logoUrl || null);
        setBranchLogoFile(null);
    };

    const handleAddBranchClick = () => {
        setSelectedBranch(null);
        setIsAddingBranch(true);
        setBranchForm({
            gymName: '',
            phone: '',
            whatsapp: '',
            email: '',
            slogan: '',
            website: '',
            address: '',
            city: '',
            state: '',
            pincode: '',
            phoneCountryCode: '+91',
            isActive: true,
            authorizedSignatory: '',
            signatureImage: ''
        });
        setBranchLogoPreview(null);
        setBranchLogoFile(null);
    };

    const handleBranchFormChange = (e) => {
        const { name, value, type, checked } = e.target;
        setBranchForm(prev => ({
            ...prev,
            [name]: type === 'checkbox' ? checked : value
        }));
    };

    const handleBranchLogoSelect = (e) => {
        const file = e.target.files[0];
        if (!file) return;
        if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
            showToast('Only PNG, JPEG, or WebP images are allowed', 'error');
            return;
        }
        setBranchLogoFile(file);
        setBranchLogoPreview(URL.createObjectURL(file));
    };

    const handleDeleteBranchLogo = async () => {
        if (branchLogoFile) {
            setBranchLogoFile(null);
            setBranchLogoPreview(selectedBranch?.logoUrl || null);
            showToast('Selection cleared', 'success');
            return;
        }
        if (!selectedBranch) {
            setBranchLogoPreview(null);
            return;
        }
        try {
            const url = selectedBranch.isDefault
                ? '/api/branch-details/logo'
                : `/api/branch-details/branch/${selectedBranch.id}/logo`;
            const res = await api.delete(url);
            if (res.ok) {
                setBranchLogoPreview(null);
                showToast('Logo deleted successfully', 'success');
                fetchBranches();
            } else {
                showToast('Failed to delete logo', 'error');
            }
        } catch (e) {
            showToast('Failed to delete logo', 'error');
        }
    };

    const handleSignatureSelect = (e) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file) return;
        if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
            showToast('Only PNG, JPEG, or WebP images are allowed', 'error');
            return;
        }
        const objectUrl = URL.createObjectURL(file);
        const img = new Image();
        img.onload = () => {
            URL.revokeObjectURL(objectUrl);
            const maxW = 480;
            const maxH = 180;
            const srcW = img.naturalWidth || img.width || maxW;
            const srcH = img.naturalHeight || img.height || maxH;
            const scale = Math.min(maxW / srcW, maxH / srcH, 1);
            const targetW = Math.max(1, Math.round(srcW * scale));
            const targetH = Math.max(1, Math.round(srcH * scale));
            const canvas = document.createElement('canvas');
            canvas.width = targetW;
            canvas.height = targetH;
            const ctx = canvas.getContext('2d');
            if (!ctx) {
                showToast('Failed to process signature image', 'error');
                return;
            }
            ctx.drawImage(img, 0, 0, targetW, targetH);
            let dataUrl = canvas.toDataURL('image/png');
            if (dataUrl.length > 200000) {
                // A photo is too large as PNG. Put it on white and save it as JPEG.
                ctx.globalCompositeOperation = 'destination-over';
                ctx.fillStyle = '#ffffff';
                ctx.fillRect(0, 0, targetW, targetH);
                dataUrl = canvas.toDataURL('image/jpeg', 0.85);
            }
            if (dataUrl.length > 200000) {
                showToast('Signature image exceeds 200000 characters. Use a smaller image.', 'error');
                return;
            }
            setBranchForm(prev => ({ ...prev, signatureImage: dataUrl }));
        };
        img.onerror = () => {
            URL.revokeObjectURL(objectUrl);
            showToast('Failed to load signature image', 'error');
        };
        img.src = objectUrl;
    };

    const handleRemoveSignature = () => {
        setBranchForm(prev => ({ ...prev, signatureImage: '' }));
    };

    const handleSaveBranch = async () => {
        if (!branchForm.gymName) {
            showToast('Branch name is required', 'error');
            return;
        }
        setSavingBranch(true);
        try {
            let branchId = selectedBranch?.id;
            if (selectedBranch) {
                const url = selectedBranch.isDefault
                    ? '/api/branch-details'
                    : `/api/branch-details/branch/${selectedBranch.id}`;
                const res = await api.put(url, branchForm);
                if (!res.ok) throw new Error('Failed to update branch details');
            } else {
                const res = await api.post('/api/branch-details/branch', branchForm);
                if (!res.ok) throw new Error('Failed to create branch');
                branchId = res.data.id;
            }

            if (branchLogoFile && branchId) {
                const uploadUrl = (selectedBranch?.isDefault || (!selectedBranch && branches.length === 0))
                    ? '/api/branch-details/logo'
                    : `/api/branch-details/branch/${branchId}/logo`;
                const logoRes = await api.uploadFile(uploadUrl, await prepareLogoFile(branchLogoFile));
                if (!logoRes.ok) throw new Error(api.extractErrorMessage(logoRes.data, logoRes.error || 'Failed to upload branch logo'));
            }

            showToast(selectedBranch ? 'Branch details updated successfully' : 'Branch created successfully', 'success');
            setSelectedBranch(null);
            setIsAddingBranch(false);
            fetchBranches();
        } catch (e) {
            showToast(e.message || 'Failed to save branch details', 'error');
        } finally {
            setSavingBranch(false);
        }
    };

    // ---- WhatsApp Templates ----
    const fetchWaTemplates = async () => {
        try {
            const res = await api.get('/api/whatsapp-templates');
            if (res.ok) {
                const data = res.data;
                setWaTemplates(data);
                const active = data.find(t => t.templateType === activeTemplateType);
                if (active) setEditingTemplate(active.messageTemplate);
            }
        } catch (e) {
            console.error('Failed to load WhatsApp templates', e);
        }
    };

    useEffect(() => {
        const active = waTemplates.find(t => t.templateType === activeTemplateType);
        setEditingTemplate(active ? active.messageTemplate : '');
    }, [activeTemplateType, waTemplates]);

    // Live preview
    useEffect(() => {
        const gymName = gymDetails.gymName || 'Your Gym';
        let rendered = editingTemplate
            .replace(/{customerName}/g, 'John Doe')
            .replace(/{gymName}/g, gymName)
            .replace(/{total}/g, '3,000')
            .replace(/{paidAmount}/g, '3,000')
            .replace(/{balance}/g, '0')
            .replace(/{planType}/g, 'Strength')
            .replace(/{planPeriod}/g, 'Monthly')
            .replace(/{date}/g, new Date().toLocaleDateString())
            .replace(/{paymentMode}/g, 'CASH')
            .replace(/{branchName}/g, 'Main Branch')
            .replace(/{daysLeft}/g, '3')
            .replace(/{expiryDate}/g, '28/02/2026');
        setTemplatePreview(rendered);
    }, [editingTemplate, gymDetails.gymName]);

    const handleSaveTemplate = async () => {
        setSavingTemplate(true);
        try {
            const res = await api.put(`/api/whatsapp-templates/${encodeURIComponent(activeTemplateType)}`, { messageTemplate: editingTemplate });
            if (res.ok) {
                showToast('Template saved successfully', 'success');
                fetchWaTemplates();
            } else {
                showToast(api.extractErrorMessage(res.data, 'Failed to save template'), 'error');
            }
        } catch (e) {
            showToast(e.message || 'Failed to save template', 'error');
        } finally {
            setSavingTemplate(false);
        }
    };

    const handleChange = (e) => {
        const { name, value, type, checked } = e.target;
        setSettings(prev => ({
            ...prev,
            [name]: type === 'checkbox' ? checked : (type === 'number' ? parseFloat(value) || 0 : value)
        }));
    };

    const handleSave = async () => {
        setSaving(true);
        let success = true;

        try {
            // Save Settings (General, GST, Billing, Stock, Notifications)
            if (JSON.stringify(settings) !== JSON.stringify(initialSettings)) {
                const res = await api.put('/api/settings', settings);
                if (res.ok) {
                    setInitialSettings(settings);
                } else {
                    success = false;
                    showToast('Failed to save general settings', 'error');
                }
            }

            // Save Pricing Matrix
            if (JSON.stringify(pricingMatrix) !== JSON.stringify(initialPricingMatrix)) {
                const data = {};
                for (const [plan, periods] of Object.entries(pricingMatrix)) {
                    data[plan] = {};
                    for (const [period, config] of Object.entries(periods)) {
                        data[plan][period] = config.price;
                    }
                }

                const res = await api.post('/api/settings/pricing/member-matrix/bulk', { matrix: data });
                if (res.ok) {
                    setInitialPricingMatrix(pricingMatrix);
                } else {
                    success = false;
                    showToast('Failed to save pricing', 'error');
                }
            }

            // Save PT Pricing Matrix
            if (JSON.stringify(ptPricingMatrix) !== JSON.stringify(initialPtPricingMatrix)) {
                const data = {};
                for (const [plan, periods] of Object.entries(ptPricingMatrix)) {
                    data[plan] = {};
                    for (const [period, config] of Object.entries(periods)) {
                        data[plan][period] = config.price;
                    }
                }

                const res = await api.post('/api/settings/pricing/pt-matrix/bulk', { matrix: data });
                if (res.ok) {
                    setInitialPtPricingMatrix(ptPricingMatrix);
                } else {
                    success = false;
                    showToast('Failed to save PT pricing', 'error');
                }
            }

            // Protein defaults removed - pricing is handled per-supplement

            if (success) {
                showToast('All changes saved successfully', 'success');
            }
        } catch (e) {
            showToast('An error occurred while saving', 'error');
        } finally {
            setSaving(false);
        }
    };

    const handleAddPlan = (name) => {
        if (pricingMatrix[name]) {
            showToast(`Plan "${name}" already exists`, 'error');
            return;
        }
        setPricingMatrix(prev => ({ ...prev, [name]: {} }));
        showToast(`Plan "${name}" added`, 'success');
        setIsAddPlanModalOpen(false);
    };

    const handlePricingChange = (plan, period, value) => {
        setPricingMatrix(prev => ({
            ...prev,
            [plan]: {
                ...(prev[plan] || {}),
                [period]: { ...(prev[plan]?.[period] || {}), price: parseFloat(value) || 0 }
            }
        }));
    };

    const handleAddPtPlan = (name) => {
        if (ptPricingMatrix[name]) {
            showToast(`PT Plan "${name}" already exists`, 'error');
            return;
        }
        setPtPricingMatrix(prev => ({ ...prev, [name]: {} }));
        showToast(`PT Plan "${name}" added`, 'success');
        setIsAddPtPlanModalOpen(false);
    };

    const handlePtPricingChange = (plan, period, value) => {
        setPtPricingMatrix(prev => ({
            ...prev,
            [plan]: {
                ...(prev[plan] || {}),
                [period]: { ...(prev[plan]?.[period] || {}), price: parseFloat(value) || 0 }
            }
        }));
    };

    const handleEditTerm = (term) => {
        setIsEditingTerm(term.id);
        setTermForm({ text: term.text, appliesTo: term.appliesTo });
    };

    const handleCancelEditTerm = () => {
        setIsEditingTerm(null);
        setTermForm({ text: '', appliesTo: [] });
    };

    const handleSaveTerm = async () => {
        if (!termForm.text || termForm.appliesTo.length === 0) {
            showToast('Text and at least one billing page are required', 'error');
            return;
        }
        try {
            const payload = { ...termForm, isActive: true, sortOrder: 0 };
            const res = isEditingTerm
                ? await api.put(`/api/terms/${isEditingTerm}`, payload)
                : await api.post('/api/terms', payload);
            if (res.ok) {
                fetchTerms();
                handleCancelEditTerm();
                showToast(isEditingTerm ? 'Term updated' : 'Term added', 'success');
            } else {
                showToast('Failed to save term', 'error');
            }
        } catch (e) {
            showToast('Failed to save term', 'error');
        }
    };

    const handleDeleteTerm = async (id) => {
        setConfirmModal({
            isOpen: true,
            title: 'Delete Term',
            message: 'Are you sure you want to delete this term?',
            action: async () => {
                try {
                    const res = await api.delete(`/api/terms/${id}`);
                    if (res.ok) {
                        fetchTerms();
                        showToast('Term deleted', 'success');
                    } else {
                        showToast('Failed to delete term', 'error');
                    }
                } catch (e) {
                    showToast('Failed to delete term', 'error');
                }
            }
        });
    };

    // Removed individual save handlers as we now have a global save

    // Protein defaults removed

    // Removed individual save handlers as we now have a global save

    if (loading) {
        return (
            <div className="flex items-center justify-center h-64">
                <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
            </div>
        );
    }

    const periods = ['Daily', 'Monthly', 'Quaterly', 'HalfYearly', 'Yearly'];
    const defaultBrands = ['Optimum Nutrition', 'MuscleBlaze', 'Dymatize', 'MyProtein', 'GNC', 'MuscleTech'];

    const hasChanges = () => {
        const settingsChanged = JSON.stringify(settings) !== JSON.stringify(initialSettings);
        const pricingChanged = JSON.stringify(pricingMatrix) !== JSON.stringify(initialPricingMatrix);
        const ptPricingChanged = JSON.stringify(ptPricingMatrix) !== JSON.stringify(initialPtPricingMatrix);

        return settingsChanged || pricingChanged || ptPricingChanged;
    };

    const showSaveButton = hasChanges();

    return (
        <div className=" mx-auto space-y-6">
            {/* Header */}
            <div className="flex justify-between items-center">
                <div>
                    <h1 className="text-2xl font-bold text-zinc-900 dark:text-white">Settings</h1>
                    <p className="text-sm text-zinc-500 mt-1">Configure your gym's preferences and pricing</p>
                </div>
                {showSaveButton && (
                    <button
                        onClick={handleSave}
                        disabled={saving}
                        className="flex items-center gap-2 px-5 py-2.5 text-sm font-semibold rounded-lg text-white bg-primary hover:bg-teal-700 shadow-md transition-all disabled:opacity-50 animate-in fade-in slide-in-from-right-4 duration-300"
                    >
                        <Save size={16} />
                        {saving ? 'Saving...' : 'Save Changes'}
                    </button>
                )}
            </div>

            {/* Tabs */}
            <div className="flex gap-2 border-b border-zinc-200 dark:border-zinc-800 overflow-x-auto">
                {tabs.map(tab => {
                    const Icon = tab.icon;
                    return (
                        <button
                            key={tab.id}
                            onClick={() => setActiveTab(tab.id)}
                            className={`flex items-center gap-2 px-4 py-3 text-sm font-medium border-b-2 transition-colors whitespace-nowrap ${activeTab === tab.id
                                ? 'border-primary text-primary'
                                : 'border-transparent text-zinc-500 hover:text-zinc-900 dark:hover:text-white'
                                }`}
                        >
                            <Icon size={16} />
                            {tab.label}
                        </button>
                    );
                })}
            </div>

            {/* General Tab */}
            {activeTab === 'general' && (
                <div className={cardStyle}>
                    <h2 className="text-lg font-bold text-zinc-900 dark:text-white mb-4">General Settings</h2>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        <div>
                            <label className={labelStyle}>Currency</label>
                            <select name="currency" value={settings.currency} onChange={handleChange} className={inputStyle}>
                                <option value="INR">INR (₹)</option>
                                <option value="USD">USD ($)</option>
                                <option value="EUR">EUR (€)</option>
                            </select>
                        </div>
                        <div>
                            <label className={labelStyle}>Date Format</label>
                            <select name="dateFormat" value={settings.dateFormat} onChange={handleChange} className={inputStyle}>
                                <option value="DD/MM/YYYY">DD/MM/YYYY</option>
                                <option value="MM/DD/YYYY">MM/DD/YYYY</option>
                                <option value="YYYY-MM-DD">YYYY-MM-DD</option>
                            </select>
                        </div>
                        <div>
                            <label className={labelStyle}>Timezone</label>
                            <select name="timezone" value={settings.timezone} onChange={handleChange} className={inputStyle}>
                                <option value="Asia/Kolkata">Asia/Kolkata (IST)</option>
                                <option value="UTC">UTC</option>
                            </select>
                        </div>
                        <div>
                            <label className={labelStyle}>Financial Year Start</label>
                            <select name="financialYearStart" value={settings.financialYearStart} onChange={handleChange} className={inputStyle}>
                                <option value="April">April</option>
                                <option value="January">January</option>
                            </select>
                        </div>
                        <div>
                            <label className={labelStyle}>Plan Expiry Alert (Days before Due Date)</label>
                            <input type="number" name="expiryRange" value={settings.expiryRange || 30} onChange={handleChange} className={inputStyle} onWheel={(e) => e.target.blur()} />
                            <p className="text-xs text-zinc-500 mt-1">Days to consider members as "Expiring Soon"</p>
                        </div>
                        <div>
                            <label className={labelStyle}>Plan Expiry Grace (Days after Due Date)</label>
                            <input type="number" name="postExpiryGraceDays" value={settings.postExpiryGraceDays || 30} onChange={handleChange} className={inputStyle} onWheel={(e) => e.target.blur()} />
                            <p className="text-xs text-zinc-500 mt-1">Days after expiry to keep in "Expiring Soon"</p>
                        </div>
                        <div>
                            <label className={labelStyle}>Admission Expiry (Days after Due Date)</label>
                            <input type="number" name="admissionExpiryDays" value={settings.admissionExpiryDays || 365} onChange={handleChange} className={inputStyle} onWheel={(e) => e.target.blur()} />
                            <p className="text-xs text-zinc-500 mt-1">Days until admission is revoked</p>
                        </div>
                        <div>
                            <label className={labelStyle}>Readmission Discount (%)</label>
                            <input type="number" name="readmissionDiscount" value={settings.readmissionDiscount || 50} onChange={handleChange} className={inputStyle} onWheel={(e) => e.target.blur()} />
                            <p className="text-xs text-zinc-500 mt-1">Discount for returning members</p>
                        </div>
                    </div>

                    <div className="mt-6 pt-6 border-t border-zinc-200 dark:border-zinc-700">
                        <h3 className="text-sm font-bold text-zinc-900 dark:text-white uppercase tracking-wider mb-4">Billing & Invoice Settings</h3>
                        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                            <div>
                                <label className={labelStyle}>Invoice Prefix</label>
                                <input type="text" name="invoicePrefix" value={settings.invoicePrefix} onChange={handleChange} className={inputStyle} />
                            </div>
                            <div>
                                <label className={labelStyle}>Receipt Prefix</label>
                                <input type="text" name="receiptPrefix" value={settings.receiptPrefix} onChange={handleChange} className={inputStyle} />
                            </div>
                            <div>
                                <label className={labelStyle}>Starting Invoice Number</label>
                                <input type="number" name="invoiceStartNumber" value={settings.invoiceStartNumber} onChange={handleChange} className={inputStyle} onWheel={(e) => e.target.blur()} />
                            </div>
                        </div>

                        <div className="mt-4 grid grid-cols-1 md:grid-cols-2 gap-4">
                            <div>
                                <label className={labelStyle}>Admission Fee (₹)</label>
                                <input type="number" name="admissionFee" value={settings.admissionFee} onChange={handleChange} className={inputStyle} min="0" onWheel={(e) => e.target.blur()} />
                            </div>
                        </div>

                        <div className="mt-4 flex items-center gap-3">
                            <input
                                type="checkbox"
                                id="showLogoOnInvoice"
                                name="showLogoOnInvoice"
                                checked={settings.showLogoOnInvoice}
                                onChange={handleChange}
                                className="w-4 h-4 text-primary rounded focus:ring-primary"
                            />
                            <label htmlFor="showLogoOnInvoice" className="text-sm text-zinc-700 dark:text-zinc-300">
                                Show logo on invoices
                            </label>
                        </div>
                    </div>
                </div>
            )}

            {/* GST Tab */}
            {activeTab === 'gst' && (
                <div className={cardStyle}>
                    <h2 className="text-lg font-bold text-zinc-900 dark:text-white mb-4">GST & Tax Configuration</h2>

                    <div className="flex items-center gap-3 mb-6 p-4 bg-zinc-50 dark:bg-zinc-800 rounded-lg">
                        <input
                            type="checkbox"
                            id="enableGST"
                            name="enableGST"
                            checked={settings.enableGST}
                            onChange={handleChange}
                            className="w-5 h-5 text-primary rounded focus:ring-primary"
                        />
                        <label htmlFor="enableGST" className="text-sm font-medium text-zinc-900 dark:text-white">
                            Enable GST Calculation
                        </label>
                    </div>

                    {settings.enableGST && (
                        <div className="space-y-6">
                            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                                <div>
                                    <label className={labelStyle}>Member GST %</label>
                                    <input type="number" name="memberGSTPercent" value={settings.memberGSTPercent} onChange={handleChange} className={inputStyle} onWheel={(e) => e.target.blur()} />
                                </div>
                                <div className="space-y-2">
                                    <label className={labelStyle}>Protein GST %</label>
                                    <input
                                        type="number"
                                        name="proteinGSTPercent"
                                        value={settings.proteinGSTPercent}
                                        onChange={handleInputChange}
                                        className={inputStyle} onWheel={(e) => e.target.blur()} />
                                </div>
                            </div>

                            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                <div className="space-y-2">
                                    <label className={labelStyle}>GSTIN</label>
                                    <input type="text" name="gstin" value={settings.gstin || ''} onChange={handleChange} placeholder="Enter your GSTIN" className={inputStyle} />
                                </div>
                                <div className="flex items-center gap-3 pt-6">
                                    <input
                                        type="checkbox"
                                        id="showGSTBreakup"
                                        name="showGSTBreakup"
                                        checked={settings.showGSTBreakup}
                                        onChange={handleChange}
                                        className="w-4 h-4 text-primary rounded focus:ring-primary"
                                    />
                                    <label htmlFor="showGSTBreakup" className="text-sm text-zinc-700 dark:text-zinc-300">
                                        Show GST breakup on invoices
                                    </label>
                                </div>
                            </div>

                            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                                <div>
                                    <label className={labelStyle}>HSN Code (Services - Memberships)</label>
                                    <input type="text" name="hsnService" value={settings.hsnService || ''} onChange={handleChange} className={inputStyle} />
                                </div>
                                <div>
                                    <label className={labelStyle}>HSN Code (Goods - Proteins)</label>
                                    <input type="text" name="hsnGoods" value={settings.hsnGoods || ''} onChange={handleChange} className={inputStyle} />
                                </div>
                            </div>
                        </div>
                    )}
                </div>
            )}

            {/* Member Pricing Tab */}
            {activeTab === 'pricing' && (
                <div className={cardStyle}>
                    <div className="flex justify-between items-center mb-4">
                        <div>
                            <h2 className="text-lg font-bold text-zinc-900 dark:text-white">Member Pricing Matrix</h2>
                            <p className="text-sm text-zinc-500">Set prices for each plan type. Add custom plans as needed.</p>
                        </div>
                        <button
                            onClick={() => setIsAddPlanModalOpen(true)}
                            className="flex items-center gap-2 px-3 py-1.5 text-xs font-semibold rounded-lg text-primary bg-primary/10 hover:bg-primary/20 transition-colors"
                        >
                            <Plus size={14} />
                            Add Plan
                        </button>
                    </div>

                    <AddPlanModal
                        isOpen={isAddPlanModalOpen}
                        onClose={() => setIsAddPlanModalOpen(false)}
                        onAdd={handleAddPlan}
                    />

                    <div className="overflow-x-auto">
                        <table className="w-full border-collapse">
                            <thead>
                                <tr className="bg-zinc-50 dark:bg-zinc-800">
                                    <th className="px-4 py-3 text-left text-xs font-bold text-zinc-500 uppercase">Plan / Period</th>
                                    {periods.map(p => (
                                        <th key={p} className="px-4 py-3 text-center text-xs font-bold text-zinc-500 uppercase">{p}</th>
                                    ))}
                                    <th className="px-4 py-3 text-center text-xs font-bold text-zinc-500 uppercase">Action</th>
                                </tr>
                            </thead>
                            <tbody>
                                {Object.keys(pricingMatrix).length === 0 && (
                                    <tr>
                                        <td colSpan={periods.length + 2} className="px-4 py-8 text-center text-zinc-500 text-sm">
                                            No plans configured. Click "Add Plan" to start.
                                        </td>
                                    </tr>
                                )}
                                {Object.keys(pricingMatrix).map(plan => (
                                    <tr key={plan} className="border-b border-zinc-100 dark:border-zinc-800">
                                        <td className="px-4 py-3 font-medium text-zinc-900 dark:text-white">{plan}</td>
                                        {periods.map(period => (
                                            <td key={period} className="px-4 py-3">
                                                <input
                                                    type="number"
                                                    value={pricingMatrix[plan]?.[period]?.price || ''}
                                                    onChange={(e) => handlePricingChange(plan, period, e.target.value)}
                                                    placeholder="₹"
                                                    className="w-24 text-center bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded px-2 py-1.5 text-sm focus:ring-2 focus:ring-primary outline-none" onWheel={(e) => e.target.blur()} />
                                            </td>
                                        ))}
                                        <td className="px-4 py-3 text-center">
                                            <button
                                                onClick={() => {
                                                    setConfirmModal({
                                                        isOpen: true,
                                                        title: 'Delete Plan',
                                                        message: `Delete plan "${plan}"? This will hide it from future selections.`,
                                                        action: async () => {
                                                            try {
                                                                const res = await api.delete(`/api/settings/pricing/member-matrix/${encodeURIComponent(plan)}`);
                                                                if (res.ok) {
                                                                    setPricingMatrix(prev => {
                                                                        const next = { ...prev };
                                                                        delete next[plan];
                                                                        setInitialPricingMatrix(next); // Sync initial state
                                                                        return next;
                                                                    });
                                                                    showToast('Plan deleted', 'success');
                                                                } else {
                                                                    throw new Error();
                                                                }
                                                            } catch (e) {
                                                                showToast('Failed to delete plan', 'error');
                                                            }
                                                        }
                                                    });
                                                }}
                                                className="text-zinc-400 hover:text-rose-500 transition-colors p-1"
                                            >
                                                <Trash2 size={16} />
                                            </button>
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </div>
            )}

            {/* PT Pricing Tab */}
            {activeTab === 'ptPricing' && (
                <div className={cardStyle}>
                    <div className="flex justify-between items-center mb-4">
                        <div>
                            <h2 className="text-lg font-bold text-zinc-900 dark:text-white">Personal Training Pricing Matrix</h2>
                            <p className="text-sm text-zinc-500">Set prices for each PT plan type. Add custom plans (e.g., 1-on-1, Group, Batch).</p>
                        </div>
                        <button
                            onClick={() => setIsAddPtPlanModalOpen(true)}
                            className="flex items-center gap-2 px-3 py-1.5 text-xs font-semibold rounded-lg text-primary bg-primary/10 hover:bg-primary/20 transition-colors"
                        >
                            <Plus size={14} />
                            Add PT Plan
                        </button>
                    </div>

                    <div className="flex items-center gap-3 mb-6 p-4 bg-zinc-50 dark:bg-zinc-800 rounded-lg">
                        <input
                            type="checkbox"
                            id="enablePersonalTraining"
                            name="enablePersonalTraining"
                            checked={settings.enablePersonalTraining}
                            onChange={handleChange}
                            className="w-5 h-5 text-primary rounded focus:ring-primary"
                        />
                        <div>
                            <label htmlFor="enablePersonalTraining" className="text-sm font-medium text-zinc-900 dark:text-white">
                                Enable Personal Training
                            </label>
                            <p className="text-xs text-zinc-500">When enabled, billing forms will show an option to add personal training</p>
                        </div>
                    </div>

                    <AddPlanModal
                        isOpen={isAddPtPlanModalOpen}
                        onClose={() => setIsAddPtPlanModalOpen(false)}
                        onAdd={handleAddPtPlan}
                    />

                    <div className="overflow-x-auto">
                        <table className="w-full border-collapse">
                            <thead>
                                <tr className="bg-zinc-50 dark:bg-zinc-800">
                                    <th className="px-4 py-3 text-left text-xs font-bold text-zinc-500 uppercase">PT Plan / Period</th>
                                    {periods.map(p => (
                                        <th key={p} className="px-4 py-3 text-center text-xs font-bold text-zinc-500 uppercase">{p}</th>
                                    ))}
                                    <th className="px-4 py-3 text-center text-xs font-bold text-zinc-500 uppercase">Action</th>
                                </tr>
                            </thead>
                            <tbody>
                                {Object.keys(ptPricingMatrix).length === 0 && (
                                    <tr>
                                        <td colSpan={periods.length + 2} className="px-4 py-8 text-center text-zinc-500 text-sm">
                                            No PT plans configured. Click "Add PT Plan" to start.
                                        </td>
                                    </tr>
                                )}
                                {Object.keys(ptPricingMatrix).map(plan => (
                                    <tr key={plan} className="border-b border-zinc-100 dark:border-zinc-800">
                                        <td className="px-4 py-3 font-medium text-zinc-900 dark:text-white flex items-center gap-2">
                                            <Dumbbell size={16} className="text-primary" />
                                            {plan}
                                        </td>
                                        {periods.map(period => (
                                            <td key={period} className="px-4 py-3">
                                                <input
                                                    type="number"
                                                    value={ptPricingMatrix[plan]?.[period]?.price || ''}
                                                    onChange={(e) => handlePtPricingChange(plan, period, e.target.value)}
                                                    placeholder="₹"
                                                    className="w-24 text-center bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded px-2 py-1.5 text-sm focus:ring-2 focus:ring-primary outline-none" onWheel={(e) => e.target.blur()} />
                                            </td>
                                        ))}
                                        <td className="px-4 py-3 text-center">
                                            <button
                                                onClick={() => {
                                                    setConfirmModal({
                                                        isOpen: true,
                                                        title: 'Delete PT Plan',
                                                        message: `Delete PT plan "${plan}"?`,
                                                        action: async () => {
                                                            try {
                                                                const res = await api.delete(`/api/settings/pricing/pt-matrix/${encodeURIComponent(plan)}`);
                                                                if (res.ok) {
                                                                    setPtPricingMatrix(prev => {
                                                                        const next = { ...prev };
                                                                        delete next[plan];
                                                                        setInitialPtPricingMatrix(next);
                                                                        return next;
                                                                    });
                                                                    showToast('PT plan deleted', 'success');
                                                                } else {
                                                                    throw new Error();
                                                                }
                                                            } catch (e) {
                                                                showToast('Failed to delete PT plan', 'error');
                                                            }
                                                        }
                                                    });
                                                }}
                                                className="text-zinc-400 hover:text-rose-500 transition-colors p-1"
                                            >
                                                <Trash2 size={16} />
                                            </button>
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </div>
            )}

            {/* Protein Pricing Tab */}
            {activeTab === 'protein' && (
                <div className={cardStyle}>
                    <h2 className="text-lg font-bold text-zinc-900 dark:text-white mb-2">Protein Pricing Defaults by Brand</h2>
                    <p className="text-sm text-zinc-500 mb-4">Default margins applied to new products. Can be overridden per product.</p>

                    <div className="overflow-x-auto">
                        <table className="w-full border-collapse">
                            <thead>
                                <tr className="bg-zinc-50 dark:bg-zinc-800">
                                    <th className="px-4 py-3 text-left text-xs font-bold text-zinc-500 uppercase">Brand</th>
                                    <th className="px-4 py-3 text-center text-xs font-bold text-zinc-500 uppercase">Margin Type</th>
                                    <th className="px-4 py-3 text-center text-xs font-bold text-zinc-500 uppercase">Margin Value</th>
                                    <th className="px-4 py-3 text-center text-xs font-bold text-zinc-500 uppercase">Offer Discount</th>
                                </tr>
                            </thead>
                            <tbody>
                                {defaultBrands.map(brand => (
                                    <tr key={brand} className="border-b border-zinc-100 dark:border-zinc-800">
                                        <td className="px-4 py-3 font-medium text-zinc-900 dark:text-white">{brand}</td>
                                        <td className="px-4 py-3">
                                            <select
                                                value={proteinDefaults[brand]?.marginType || 'percentage'}
                                                onChange={(e) => handleProteinDefaultChange(brand, 'marginType', e.target.value)}
                                                className="w-full text-center bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded px-2 py-1.5 text-sm focus:ring-2 focus:ring-primary outline-none"
                                            >
                                                <option value="percentage">Percentage (%)</option>
                                                <option value="fixed">Fixed (₹)</option>
                                            </select>
                                        </td>
                                        <td className="px-4 py-3">
                                            <input
                                                type="number"
                                                value={proteinDefaults[brand]?.marginValue || ''}
                                                onChange={(e) => handleProteinDefaultChange(brand, 'marginValue', e.target.value)}
                                                placeholder={proteinDefaults[brand]?.marginType === 'fixed' ? '₹' : '%'}
                                                className="w-24 text-center bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded px-2 py-1.5 text-sm focus:ring-2 focus:ring-primary outline-none mx-auto block" onWheel={(e) => e.target.blur()} />
                                        </td>
                                        <td className="px-4 py-3">
                                            <input
                                                type="number"
                                                value={proteinDefaults[brand]?.offerDiscount || ''}
                                                onChange={(e) => handleProteinDefaultChange(brand, 'offerDiscount', e.target.value)}
                                                placeholder="₹"
                                                className="w-24 text-center bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded px-2 py-1.5 text-sm focus:ring-2 focus:ring-primary outline-none mx-auto block" onWheel={(e) => e.target.blur()} />
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </div>
            )}

            {/* Stock Tab */}
            {activeTab === 'stock' && (
                <div className={cardStyle}>
                    <h2 className="text-lg font-bold text-zinc-900 dark:text-white mb-4">Stock Management Settings</h2>
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        <div>
                            <label className={labelStyle}>Low Stock Threshold</label>
                            <input type="number" name="lowStockThreshold" value={settings.lowStockThreshold} onChange={handleChange} className={inputStyle} onWheel={(e) => e.target.blur()} />
                            <p className="text-xs text-zinc-500 mt-1">Alert when quantity falls below this</p>
                        </div>
                        <div>
                            <label className={labelStyle}>Expiry Warning (Days)</label>
                            <input type="number" name="expiryWarningDays" value={settings.expiryWarningDays} onChange={handleChange} className={inputStyle} onWheel={(e) => e.target.blur()} />
                            <p className="text-xs text-zinc-500 mt-1">Highlight products expiring within</p>
                        </div>
                    </div>
                </div>
            )}

            {/* Notifications Tab */}
            {activeTab === 'notifications' && (
                <div className={cardStyle}>
                    <h2 className="text-lg font-bold text-zinc-900 dark:text-white mb-4">Notification Settings</h2>
                    <div className="space-y-4">
                        <div className="flex items-center gap-3 p-4 bg-zinc-50 dark:bg-zinc-800 rounded-lg">
                            <input
                                type="checkbox"
                                id="enableWhatsAppReminders"
                                name="enableWhatsAppReminders"
                                checked={settings.enableWhatsAppReminders}
                                onChange={handleChange}
                                className="w-5 h-5 text-primary rounded focus:ring-primary"
                            />
                            <div>
                                <label htmlFor="enableWhatsAppReminders" className="text-sm font-medium text-zinc-900 dark:text-white">
                                    Enable WhatsApp Reminders
                                </label>
                                <p className="text-xs text-zinc-500">Generate WhatsApp links for expiry reminders</p>
                            </div>
                        </div>

                        {settings.enableWhatsAppReminders && (
                            <div className="max-w-xs">
                                <label className={labelStyle}>Reminder Days Before Expiry</label>
                                <input type="number" name="reminderDaysBefore" value={settings.reminderDaysBefore} onChange={handleChange} className={inputStyle} onWheel={(e) => e.target.blur()} />
                                <p className="text-xs text-zinc-500 mt-1">Show reminder button this many days before expiry</p>
                            </div>
                        )}
                    </div>
                </div>
            )}

            {/* Terms & Conditions Tab */}
            {activeTab === 'terms' && (
                <div className={cardStyle}>
                    <h2 className="text-lg font-bold text-zinc-900 dark:text-white mb-4">Terms & Conditions Management</h2>
                    <p className="text-sm text-zinc-500 mb-6">Manage terms that appear on different billing pages and invoices. You can specify which billing type each term applies to.</p>

                    <div className="bg-zinc-50 dark:bg-zinc-800/50 p-4 rounded-xl border border-zinc-200 dark:border-zinc-700 mb-6">
                        <h3 className="text-sm font-bold text-zinc-900 dark:text-white mb-3">{isEditingTerm ? 'Edit Term' : 'Add New Term'}</h3>
                        <div className="space-y-4">
                            <div>
                                <label className={labelStyle}>Term Text</label>
                                <textarea
                                    value={termForm.text}
                                    onChange={e => setTermForm({ ...termForm, text: e.target.value })}
                                    className={inputStyle}
                                    rows={3}
                                    placeholder="Enter term conditions here..."
                                />
                            </div>
                            <div>
                                <div>
                                    <label className={labelStyle}>Applies To</label>
                                    <div className="flex flex-wrap gap-3 mt-2">
                                        {['Admission', 'Re-Admission', 'Renewal', 'Protein'].map(page => (
                                            <label key={page} className="flex items-center gap-2 text-sm text-zinc-700 dark:text-zinc-300">
                                                <input
                                                    type="checkbox"
                                                    checked={termForm.appliesTo.includes(page)}
                                                    onChange={(e) => {
                                                        const newAppliesTo = e.target.checked
                                                            ? [...termForm.appliesTo, page]
                                                            : termForm.appliesTo.filter(p => p !== page);
                                                        setTermForm({ ...termForm, appliesTo: newAppliesTo });
                                                    }}
                                                    className="w-4 h-4 text-primary rounded focus:ring-primary"
                                                />
                                                {page}
                                            </label>
                                        ))}
                                    </div>
                                </div>
                            </div>
                            <div className="flex justify-end gap-2 pt-2">
                                {isEditingTerm && (
                                    <button
                                        onClick={handleCancelEditTerm}
                                        className="px-4 py-2 text-sm font-bold bg-white dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 border border-zinc-200 dark:border-zinc-700 rounded-lg hover:bg-zinc-50 dark:hover:bg-zinc-700"
                                    >
                                        Cancel
                                    </button>
                                )}
                                <button
                                    onClick={handleSaveTerm}
                                    disabled={!termForm.text || termForm.appliesTo.length === 0}
                                    className="px-4 py-2 text-sm font-bold bg-primary hover:bg-teal-700 text-white rounded-lg flex items-center gap-2 disabled:opacity-50"
                                >
                                    {isEditingTerm ? <><Check size={16} /> Update Term</> : <><Plus size={16} /> Add Term</>}
                                </button>
                            </div>
                        </div>
                    </div>

                    <div className="space-y-3">
                        {terms.length === 0 ? (
                            <div className="text-center py-8 text-sm text-zinc-500">No terms configured yet.</div>
                        ) : (
                            terms.map((term, idx) => (
                                <div key={term.id} className="bg-white dark:bg-zinc-800/60 border border-zinc-200 dark:border-zinc-700 rounded-xl p-4 shadow-sm hover:shadow-md transition-shadow">
                                    <div className="flex items-start justify-between gap-4">
                                        <div className="flex-1 min-w-0">
                                            <div className="flex items-center gap-2 mb-2">
                                                <span className="bg-zinc-100 dark:bg-zinc-700 text-zinc-600 dark:text-zinc-300 text-xs font-bold rounded-md px-2 py-0.5">#{idx + 1}</span>
                                                <div className="flex flex-wrap gap-1">
                                                    {term.appliesTo.map(page => (
                                                        <span key={page} className="px-2 py-0.5 text-[10px] font-bold bg-primary/10 text-primary rounded-full uppercase tracking-wider">
                                                            {page}
                                                        </span>
                                                    ))}
                                                </div>
                                            </div>
                                            <p className="text-sm text-zinc-800 dark:text-zinc-200 whitespace-pre-wrap leading-relaxed">{term.text}</p>
                                        </div>
                                        <div className="flex items-center gap-1 shrink-0">
                                            <button onClick={() => handleEditTerm(term)} className="p-1.5 text-zinc-400 hover:text-primary transition-colors rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-700">
                                                <Pencil size={15} />
                                            </button>
                                            <button onClick={() => handleDeleteTerm(term.id)} className="p-1.5 text-zinc-400 hover:text-rose-500 transition-colors rounded-lg hover:bg-zinc-100 dark:hover:bg-zinc-700">
                                                <Trash2 size={15} />
                                            </button>
                                        </div>
                                    </div>
                                </div>
                            ))
                        )}
                    </div>
                </div>
            )}

            {/* Branch Details / Management Tab */}
            {activeTab === 'gymDetails' && (
                <div className="space-y-6">
                    {(!selectedBranch && !isAddingBranch) ? (
                        <div className={cardStyle}>
                            <div className="flex items-center justify-between mb-6">
                                <div>
                                    <h2 className="text-lg font-bold text-zinc-900 dark:text-white">Branch Details</h2>
                                    <p className="text-sm text-zinc-500">Manage your gym locations, contact details, addresses, and logos.</p>
                                </div>
                                <button
                                    onClick={handleAddBranchClick}
                                    className="flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-lg text-white bg-primary hover:bg-teal-700 shadow-md transition-colors"
                                >
                                    <Plus size={16} /> Add Branch
                                </button>
                            </div>

                            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                                {branches.map((branch) => (
                                    <div
                                        key={branch.id}
                                        className="bg-white dark:bg-zinc-800/60 border border-zinc-200 dark:border-zinc-700 rounded-xl p-5 hover:shadow-md transition-all flex flex-col justify-between"
                                    >
                                        <div>
                                            <div className="flex items-start gap-4 mb-4">
                                                <div className="w-16 h-16 rounded-lg border border-zinc-200 dark:border-zinc-700 flex items-center justify-center overflow-hidden bg-zinc-50 dark:bg-zinc-800 shrink-0">
                                                    {branch.logoUrl ? (
                                                        <img src={branch.logoUrl} alt="Logo" className="w-full h-full object-contain" />
                                                    ) : (
                                                        <Building2 size={24} className="text-zinc-400" />
                                                    )}
                                                </div>
                                                <div className="min-w-0">
                                                    <h3 className="font-bold text-zinc-900 dark:text-white truncate">{branch.gymName}</h3>
                                                    {branch.slogan && <p className="text-xs text-zinc-400 italic truncate mb-1">{branch.slogan}</p>}
                                                    <div className="flex flex-wrap gap-1.5 mt-1">
                                                        {branch.isDefault && (
                                                            <span className="px-2 py-0.5 text-[9px] font-bold bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300 rounded-md uppercase tracking-wider">
                                                                Default
                                                            </span>
                                                        )}
                                                        <span className={`px-2 py-0.5 text-[9px] font-bold rounded-md uppercase tracking-wider ${branch.isActive !== false ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300' : 'bg-zinc-100 text-zinc-800 dark:bg-zinc-700 dark:text-zinc-300'}`}>
                                                            {branch.isActive !== false ? 'Active' : 'Inactive'}
                                                        </span>
                                                    </div>
                                                </div>
                                            </div>

                                            <div className="space-y-2 text-xs text-zinc-600 dark:text-zinc-300 border-t border-zinc-100 dark:border-zinc-700/50 pt-3">
                                                {branch.phone && (
                                                    <p className="flex items-center gap-2">
                                                        <span className="font-semibold text-zinc-400">Ph:</span> {branch.phoneCountryCode || '+91'} {branch.phone}
                                                    </p>
                                                )}
                                                {branch.whatsapp && (
                                                    <p className="flex items-center gap-2">
                                                        <span className="font-semibold text-zinc-400">WA:</span> {branch.phoneCountryCode || '+91'} {branch.whatsapp}
                                                    </p>
                                                )}
                                                {branch.email && (
                                                    <p className="flex items-center gap-2">
                                                        <span className="font-semibold text-zinc-400">Email:</span> {branch.email}
                                                    </p>
                                                )}
                                                {(branch.address || branch.city) && (
                                                    <p className="line-clamp-2 mt-1 text-zinc-500">
                                                        {[branch.address, branch.city, branch.state, branch.pincode].filter(Boolean).join(', ')}
                                                    </p>
                                                )}
                                            </div>
                                        </div>

                                        <button
                                            onClick={() => handleEditBranch(branch)}
                                            className="w-full mt-4 flex items-center justify-center gap-1.5 py-2 border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-700/50 text-zinc-700 dark:text-zinc-300 text-sm font-semibold rounded-lg transition-colors"
                                        >
                                            <Pencil size={14} /> Edit Details
                                        </button>
                                    </div>
                                ))}
                            </div>
                        </div>
                    ) : (
                        <div className={cardStyle}>
                            <div className="flex items-center gap-3 mb-6">
                                <button
                                    onClick={() => { setSelectedBranch(null); setIsAddingBranch(false); }}
                                    className="p-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800 text-zinc-600 dark:text-zinc-400 transition-colors"
                                >
                                    <ArrowLeft size={16} />
                                </button>
                                <div>
                                    <h2 className="text-lg font-bold text-zinc-900 dark:text-white">
                                        {isAddingBranch ? 'Add New Branch' : `Edit Branch: ${selectedBranch?.gymName}`}
                                    </h2>
                                    <p className="text-sm text-zinc-500">These details appear on invoices, receipts, and WhatsApp messages for this location.</p>
                                </div>
                            </div>

                            <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                                {/* Logo Section */}
                                <div className="flex flex-col items-center gap-3">
                                    <PassportPhotoPicker
                                        value={branchLogoPreview}
                                        name={branchForm.gymName}
                                        objectFit="contain"
                                        accept="image/png,image/jpeg,image/webp"
                                        onSelect={(file) => {
                                            if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
                                                showToast('Only PNG, JPEG, or WebP images are allowed', 'error');
                                                return;
                                            }
                                            setBranchLogoFile(file);
                                            setBranchLogoPreview(URL.createObjectURL(file));
                                        }}
                                        onRemove={branchLogoPreview ? handleDeleteBranchLogo : undefined}
                                        testId="branch-logo-picker"
                                    />
                                </div>

                                {/* Details Fields */}
                                <div className="lg:col-span-2 grid grid-cols-1 md:grid-cols-2 gap-4">
                                    <div>
                                        <label className={labelStyle}>Branch / Gym Name <span className="text-rose-500">*</span></label>
                                        <input name="gymName" value={branchForm.gymName} onChange={handleBranchFormChange} className={inputStyle} placeholder="Branch name" />
                                    </div>
                                    <div>
                                        <label className={labelStyle}>Phone Country Code</label>
                                        <input name="phoneCountryCode" value={branchForm.phoneCountryCode} onChange={handleBranchFormChange} className={inputStyle} placeholder="+91" />
                                    </div>
                                    <div>
                                        <label className={labelStyle}>Phone</label>
                                        <input name="phone" value={branchForm.phone} onChange={handleBranchFormChange} className={inputStyle} placeholder="Phone number" />
                                    </div>
                                    <div>
                                        <label className={labelStyle}>WhatsApp</label>
                                        <input name="whatsapp" value={branchForm.whatsapp} onChange={handleBranchFormChange} className={inputStyle} placeholder="WhatsApp number" />
                                    </div>
                                    <div>
                                        <label className={labelStyle}>Email</label>
                                        <input name="email" value={branchForm.email} onChange={handleBranchFormChange} className={inputStyle} placeholder="Email address" />
                                    </div>
                                    <div>
                                        <label className={labelStyle}>Slogan / Tagline</label>
                                        <input name="slogan" value={branchForm.slogan} onChange={handleBranchFormChange} className={inputStyle} placeholder="e.g. Train Hard, Stay Fit" />
                                    </div>
                                    <div>
                                        <label className={labelStyle}>Website</label>
                                        <input name="website" value={branchForm.website} onChange={handleBranchFormChange} className={inputStyle} placeholder="https://" />
                                    </div>
                                    <div>
                                        <label className={labelStyle}>Status</label>
                                        <select
                                            name="isActive"
                                            value={branchForm.isActive ? 'true' : 'false'}
                                            onChange={(e) => setBranchForm(prev => ({ ...prev, isActive: e.target.value === 'true' }))}
                                            disabled={selectedBranch?.isDefault}
                                            className={inputStyle}
                                        >
                                            <option value="true">Active</option>
                                            <option value="false">Inactive / Deactivated</option>
                                        </select>
                                        {selectedBranch?.isDefault && (
                                            <p className="text-xs text-zinc-400 mt-1">Default branch cannot be deactivated.</p>
                                        )}
                                    </div>
                                    <div className="md:col-span-2">
                                        <label className={labelStyle}>Address</label>
                                        <input name="address" value={branchForm.address} onChange={handleBranchFormChange} className={inputStyle} placeholder="Full address" />
                                    </div>
                                    <div>
                                        <label className={labelStyle}>City</label>
                                        <input name="city" value={branchForm.city} onChange={handleBranchFormChange} className={inputStyle} placeholder="City" />
                                    </div>
                                    <div>
                                        <label className={labelStyle}>State</label>
                                        <input name="state" value={branchForm.state} onChange={handleBranchFormChange} className={inputStyle} placeholder="State" />
                                    </div>
                                    <div>
                                        <label className={labelStyle}>Pincode</label>
                                        <input name="pincode" value={branchForm.pincode} onChange={handleBranchFormChange} className={inputStyle} placeholder="Pincode" />
                                    </div>
                                    <div>
                                        <label className={labelStyle}>Authorized Signatory Name</label>
                                        <input
                                            type="text"
                                            name="authorizedSignatory"
                                            value={branchForm.authorizedSignatory || ''}
                                            onChange={handleBranchFormChange}
                                            maxLength={80}
                                            placeholder="e.g. Rahul Sharma"
                                            aria-label="Authorized Signatory Name"
                                            className={inputStyle}
                                        />
                                    </div>
                                    <div>
                                        <label className={labelStyle}>Signature Image</label>
                                        <input
                                            type="file"
                                            accept="image/png,image/jpeg,image/webp"
                                            onChange={handleSignatureSelect}
                                            aria-label="Signature Image Upload"
                                            className="block w-full text-xs text-zinc-500 file:mr-3 file:py-2.5 file:px-3 file:rounded-lg file:border-0 file:text-xs file:font-semibold file:bg-primary/10 file:text-primary hover:file:bg-primary/20 cursor-pointer"
                                        />
                                        {branchForm.signatureImage && (
                                            <div className="mt-3 flex items-center gap-3">
                                                <img
                                                    src={branchForm.signatureImage}
                                                    alt="Authorized signature preview"
                                                    aria-label="Signature Image Preview"
                                                    className="max-h-16 max-w-[200px] object-contain rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white p-1"
                                                />
                                                <button
                                                    type="button"
                                                    onClick={handleRemoveSignature}
                                                    aria-label="Remove Signature Image"
                                                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg text-rose-600 bg-rose-50 dark:bg-rose-900/20 hover:bg-rose-100 dark:hover:bg-rose-900/40 transition-colors"
                                                >
                                                    <Trash2 size={14} />
                                                    Remove
                                                </button>
                                            </div>
                                        )}
                                    </div>
                                </div>
                            </div>
                            <div className="flex justify-end gap-3 mt-6">
                                <button
                                    onClick={() => { setSelectedBranch(null); setIsAddingBranch(false); }}
                                    className="px-5 py-2.5 text-sm font-semibold rounded-lg bg-zinc-100 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-200 dark:hover:bg-zinc-700 transition-colors"
                                >
                                    Cancel
                                </button>
                                <button
                                    onClick={handleSaveBranch}
                                    disabled={savingBranch}
                                    className="flex items-center gap-2 px-5 py-2.5 text-sm font-semibold rounded-lg text-white bg-primary hover:bg-teal-700 shadow-md transition-all disabled:opacity-50"
                                >
                                    <Save size={16} />
                                    {savingBranch ? 'Saving...' : 'Save Branch Details'}
                                </button>
                            </div>
                        </div>
                    )}
                </div>
            )}

            {/* WhatsApp Templates Tab */}
            {activeTab === 'whatsapp' && (
                <div className={cardStyle}>
                    <h2 className="text-lg font-bold text-zinc-900 dark:text-white mb-4">WhatsApp Message Templates</h2>
                    <p className="text-sm text-zinc-500 mb-6">Customize the greeting message sent with invoice PDFs for each billing type.</p>

                    {/* Template Type Selector */}
                    <div className="flex gap-2 mb-6 flex-wrap">
                        {WA_TEMPLATE_TYPES.map(type => (
                            <button
                                key={type}
                                onClick={() => setActiveTemplateType(type)}
                                className={`px-4 py-2 rounded-lg text-sm font-medium transition-all ${activeTemplateType === type
                                    ? 'bg-primary text-white shadow-md'
                                    : 'bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200 dark:hover:bg-zinc-700'}`}
                            >
                                {type}
                            </button>
                        ))}
                    </div>

                    <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                        {/* Editor */}
                        <div>
                            <label className={labelStyle}>Message Template</label>
                            <textarea
                                value={editingTemplate}
                                onChange={(e) => setEditingTemplate(e.target.value)}
                                rows={6}
                                className={inputStyle + ' resize-none font-mono'}
                                placeholder="Type your WhatsApp message template here..."
                            />
                            <div className="mt-3">
                                <p className="text-xs font-bold text-zinc-500 uppercase tracking-wider mb-2">Available Placeholders (click to insert):</p>
                                <div className="flex flex-wrap gap-1.5">
                                    {(EXPIRY_TEMPLATE_TYPES.has(activeTemplateType) ? EXPIRY_PLACEHOLDERS : BILLING_PLACEHOLDERS).map(ph => (
                                        <button
                                            key={ph}
                                            type="button"
                                            onClick={() => setEditingTemplate(prev => prev + ' ' + ph)}
                                            className="px-2 py-1 text-[11px] font-mono bg-primary/10 text-primary rounded-md hover:bg-primary/20 transition-colors cursor-pointer"
                                        >
                                            {ph}
                                        </button>
                                    ))}
                                </div>
                            </div>
                        </div>

                        {/* Live Preview */}
                        <div>
                            <label className={labelStyle}>Live Preview</label>
                            <div className="bg-[#DCF8C6] dark:bg-[#005C4B] rounded-xl p-4 min-h-[160px] text-sm text-zinc-900 dark:text-white whitespace-pre-wrap shadow-inner">
                                {templatePreview || <span className="text-zinc-400 italic">Preview will appear here...</span>}
                            </div>
                            <p className="text-xs text-zinc-400 mt-2">This is how the message will appear in WhatsApp (with actual customer data).</p>
                        </div>
                    </div>

                    <div className="flex justify-end mt-6">
                        <button onClick={handleSaveTemplate} disabled={savingTemplate} className="flex items-center gap-2 px-5 py-2.5 text-sm font-semibold rounded-lg text-white bg-primary hover:bg-teal-700 shadow-md transition-all disabled:opacity-50">
                            <Save size={16} />
                            {savingTemplate ? 'Saving...' : 'Save Template'}
                        </button>
                    </div>
                </div>
            )}

            <ConfirmModal
                isOpen={confirmModal.isOpen}
                title={confirmModal.title}
                message={confirmModal.message}
                onClose={() => setConfirmModal({ isOpen: false, action: null, title: '', message: '' })}
                onConfirm={confirmModal.action}
                confirmText="Delete"
                isDestructive={true}
            />
        </div>
    );
}
