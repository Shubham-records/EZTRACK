import React, { useState, useEffect, useRef } from 'react';
import { X, Save, Camera } from 'lucide-react';
import { useToast } from "@/context/ToastContext";
import { getAuthHeaders, api } from '@/lib/api';

const inputClass = "w-full px-3 py-2 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 text-zinc-900 dark:text-white text-sm focus:ring-2 focus:ring-primary outline-none transition-all";
const labelClass = "text-xs font-semibold text-zinc-500 dark:text-zinc-400 uppercase tracking-wider";

export default function AddMemberModal({ isOpen, onClose, onSuccess }) {
    const { showToast } = useToast();
    const [loading, setLoading] = useState(false);
    const [imageFile, setImageFile] = useState(null);
    const [imagePreview, setImagePreview] = useState(null);
    const imageInputRef = useRef(null);

    const getInitialFormData = () => ({
        Name: '',
        MembershipReceiptnumber: '',
        Gender: 'Male',
        Age: '',
        height: '',
        weight: '',
        DateOfJoining: new Date().toISOString().split('T')[0],
        DateOfReJoin: '',
        Billtype: '',
        PlanPeriod: '',
        PlanType: '',
        LastPaymentDate: new Date().toISOString().split('T')[0],
        NextDuedate: '',
        LastPaymentAmount: '',
        RenewalReceiptNumber: '',
        MembershipExpiryDate: '',
        Aadhaar: '',
        Address: '',
        Mobile: '',
        Whatsapp: '',
        Remark: '',
    });

    const [formData, setFormData] = useState(getInitialFormData());
    const [plans, setPlans] = useState([]);
    const [pricingMatrix, setPricingMatrix] = useState({});

    useEffect(() => {
        if (!isOpen) return;

        // Fetch plans
        const fetchPlans = async () => {
            try {
                const res = await api.get('/api/settings/pricing/member-matrix');
                if (res.ok) {
                    setPricingMatrix(res.data);
                    setPlans(Object.keys(res.data));
                }
            } catch (e) {
                console.error("Failed to fetch plans", e);
            }
        };

        // Fetch next client number
        const fetchClientNumber = async () => {
            try {
                const res = await api.get('/api/members/generate-client-number');
                if (res.ok) {
                    setFormData(prev => ({ ...prev, MembershipReceiptnumber: res.data.clientNumber }));
                }
            } catch (e) {
                console.error("Failed to fetch client number", e);
            }
        };

        fetchPlans();
        fetchClientNumber();
    }, [isOpen]);

    // Auto-calculate NextDuedate and MembershipExpiryDate from PlanPeriod
    useEffect(() => {
        if (formData.PlanPeriod && formData.DateOfJoining) {
            const periodMap = {
                'Monthly': 1, 'Quarterly': 3, 'Half Yearly': 6, 'Yearly': 12,
                '1 Month': 1, '3 Months': 3, '6 Months': 6, '12 Months': 12,
            };
            const months = periodMap[formData.PlanPeriod];
            if (months) {
                const joinDate = new Date(formData.DateOfJoining);
                const expiryDate = new Date(joinDate);
                expiryDate.setMonth(expiryDate.getMonth() + months);
                expiryDate.setDate(expiryDate.getDate() - 1);
                const expiryDateStr = expiryDate.toISOString().split('T')[0];
                setFormData(prev => ({
                    ...prev,
                    MembershipExpiryDate: expiryDateStr,
                    NextDuedate: expiryDateStr
                }));
            } else if (formData.PlanPeriod === 'Daily') {
                const joinDate = new Date(formData.DateOfJoining);
                const expiryDateStr = joinDate.toISOString().split('T')[0];
                const dueDate = new Date(joinDate);
                dueDate.setDate(dueDate.getDate() + 1);
                const dueDateStr = dueDate.toISOString().split('T')[0];
                setFormData(prev => ({
                    ...prev,
                    MembershipExpiryDate: expiryDateStr,
                    NextDuedate: dueDateStr
                }));
            }
        }
    }, [formData.PlanPeriod, formData.DateOfJoining]);

    // Auto-set price from plan matrix
    useEffect(() => {
        if (formData.PlanType && formData.PlanPeriod && pricingMatrix[formData.PlanType]) {
            const priceConfig = pricingMatrix[formData.PlanType][formData.PlanPeriod];
            if (priceConfig && priceConfig.price) {
                setFormData(prev => ({ ...prev, LastPaymentAmount: priceConfig.price }));
            }
        }
    }, [formData.PlanType, formData.PlanPeriod]);

    const handleChange = (e) => {
        setFormData({ ...formData, [e.target.name]: e.target.value });
    };

    const handleSubmit = async (e) => {
        e.preventDefault();
        setLoading(true);
        try {
            const response = await api.post('/api/members', formData);

            if (!response.ok) {
                throw new Error(response.data?.detail || 'Failed to add member');
            }

            const createdMember = response.data;

            // Upload image if selected
            if (imageFile && createdMember?.id) {
                try {
                    await api.uploadFile(`/api/members/${createdMember.id}/image`, imageFile);
                } catch (imgErr) {
                    console.error('Image upload failed:', imgErr);
                }
            }

            showToast('Member added successfully', 'success');
            onSuccess();
            onClose();
            setFormData(getInitialFormData());
            setImageFile(null);
            setImagePreview(null);
        } catch (error) {
            showToast(error.message, 'error');
        } finally {
            setLoading(false);
        }
    };

    if (!isOpen) return null;

    return (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4 overflow-y-auto">
            <div className="bg-white dark:bg-zinc-900 rounded-xl shadow-xl w-full max-w-[95%] md:max-w-[80%] max-h-[90vh] overflow-y-auto stitch-scrollbar flex flex-col">
                <div className="p-4 border-b border-zinc-200 dark:border-zinc-800 flex justify-between items-center sticky top-0 bg-white dark:bg-zinc-900 z-10">
                    <h2 className="text-xl font-bold text-zinc-900 dark:text-white">Add New Member</h2>
                    <button onClick={onClose} className="p-1 hover:bg-zinc-100 dark:hover:bg-zinc-800 rounded-full transition-colors">
                        <X size={20} className="text-zinc-500" />
                    </button>
                </div>

                <form autoComplete="off" onSubmit={handleSubmit} className="p-6 space-y-6">
                    {/* Personal Information */}
                    <div>
                        <h3 className="text-sm font-semibold text-primary uppercase tracking-wider mb-3 border-b border-zinc-100 dark:border-zinc-800 pb-2">Personal Information</h3>
                        <div className="flex flex-col lg:flex-row gap-6">
                            <div className="flex-1 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                                <div className="space-y-1">
                                    <label className={labelClass}>Name <span className="text-rose-500">*</span></label>
                                    <input name="Name" value={formData.Name} onChange={handleChange} required pattern="[A-Za-z\s]{2,50}" title="Name must contain only letters and spaces (2-50 characters)" maxLength="50" className={inputClass} />
                                </div>
                                <div className="space-y-1">
                                    <label className={labelClass}>Client No.</label>
                                    <input type="text" name="MembershipReceiptnumber" value={formData.MembershipReceiptnumber} onChange={handleChange} pattern="[0-9]{1,10}" title="Client number must be a number up to 10 digits" maxLength="10" className={inputClass} />
                                </div>
                                <div className="space-y-1">
                                    <label className={labelClass}>Gender</label>
                                    <select name="Gender" value={formData.Gender} onChange={handleChange} className={inputClass}>
                                        <option value="Male">Male</option>
                                        <option value="Female">Female</option>
                                        <option value="Other">Other</option>
                                    </select>
                                </div>
                                <div className="space-y-1">
                                    <label className={labelClass}>Age</label>
                                    <input type="number" name="Age" value={formData.Age} onChange={formData.Age ? handleChange : (e) => setFormData(prev => ({ ...prev, Age: e.target.value ? parseInt(e.target.value) : '' }))} min="1" max="120" maxLength="3" title="Age must be 1-120" className={inputClass} onWheel={(e) => e.target.blur()} />
                                </div>
                                <div className="space-y-1">
                                    <label className={labelClass}>Height</label>
                                    <input name="height" value={formData.height} onChange={handleChange} placeholder="e.g. 5.8" pattern="^[0-9](\.[0-9]{1,2})?$" title="Height must be numeric (e.g. 5.8)" maxLength="4" className={inputClass} />
                                </div>
                                <div className="space-y-1">
                                    <label className={labelClass}>Weight (kg)</label>
                                    <input type="number" name="weight" value={formData.weight} onChange={handleChange} min="1" max="500" title="Weight must be a number between 1 and 500" className={inputClass} onWheel={(e) => e.target.blur()} />
                                </div>
                                <div className="space-y-1">
                                    <label className={labelClass}>Mobile</label>
                                    <input type="tel" name="Mobile" value={formData.Mobile} onChange={handleChange} pattern="[0-9]{10}" title="Mobile must be exactly 10 digits" maxLength="10" className={inputClass} />
                                </div>
                                <div className="space-y-1">
                                    <label className={labelClass}>WhatsApp</label>
                                    <input type="tel" name="Whatsapp" value={formData.Whatsapp} onChange={handleChange} pattern="[0-9]{10}" title="WhatsApp must be exactly 10 digits" maxLength="10" className={inputClass} />
                                </div>
                                <div className="space-y-1">
                                    <label className={labelClass}>Aadhaar</label>
                                    <input type="text" name="Aadhaar" value={formData.Aadhaar} onChange={handleChange} pattern="[0-9]{12}" title="Aadhaar must be exactly 12 digits" maxLength="12" className={inputClass} />
                                </div>
                                <div className="space-y-1 md:col-span-2 lg:col-span-3">
                                    <label className={labelClass}>Address</label>
                                    <input name="Address" value={formData.Address} onChange={handleChange} maxLength="150" className={inputClass} />
                                </div>
                            </div>

                            {/* Wikipedia-style Passport Photo sidebar */}
                            <div className="w-full lg:w-44 shrink-0 flex flex-col items-center justify-start border border-zinc-200 dark:border-zinc-800 bg-zinc-50/50 dark:bg-zinc-800/20 p-4 rounded-xl h-fit">
                                <div className="relative mb-3">
                                    {imagePreview ? (
                                        <img src={imagePreview} alt="Preview" className="w-28 h-36 rounded-md object-cover border-2 border-primary/30" />
                                    ) : (
                                        <div className="w-28 h-36 rounded-md bg-gradient-to-br from-primary/10 to-teal-500/10 border border-dashed border-zinc-300 dark:border-zinc-600 flex flex-col items-center justify-center text-center p-2">
                                            <Camera size={20} className="text-zinc-400 mb-1" />
                                            <span className="text-[10px] text-zinc-400 font-medium">Passport Photo</span>
                                        </div>
                                    )}
                                    <input
                                        ref={imageInputRef}
                                        type="file"
                                        accept="image/jpeg,image/png,image/webp"
                                        className="hidden"
                                        onChange={(e) => {
                                            const file = e.target.files?.[0];
                                            if (file) {
                                                setImageFile(file);
                                                setImagePreview(URL.createObjectURL(file));
                                            }
                                        }}
                                    />
                                </div>
                                <div className="flex flex-col gap-1 w-full">
                                    <button
                                        type="button"
                                        onClick={() => imageInputRef.current?.click()}
                                        className="w-full px-3 py-1.5 text-xs font-semibold rounded-lg border border-primary text-primary hover:bg-primary/10 transition-colors"
                                    >
                                        {imagePreview ? 'Change Photo' : 'Add Photo'}
                                    </button>
                                    {imagePreview && (
                                        <button
                                            type="button"
                                            onClick={() => { setImageFile(null); setImagePreview(null); if (imageInputRef.current) imageInputRef.current.value = ''; }}
                                            className="w-full px-3 py-1 text-xs text-rose-500 hover:text-rose-600 transition-colors"
                                        >
                                            Remove
                                        </button>
                                    )}
                                    <p className="text-[9px] text-zinc-400 text-center leading-tight mt-1">JPG, PNG or WebP.<br />Max 5MB.</p>
                                </div>
                            </div>
                        </div>
                    </div>

                    {/* Membership Details */}
                    <div>
                        <h3 className="text-sm font-semibold text-primary uppercase tracking-wider mb-3 border-b border-zinc-100 dark:border-zinc-800 pb-2">Membership Details</h3>
                        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                            <div className="space-y-1">
                                <label className={labelClass}>Joining Date</label>
                                <input type="date" name="DateOfJoining" value={formData.DateOfJoining} onChange={handleChange} className={inputClass} />
                            </div>
                            <div className="space-y-1">
                                <label className={labelClass}>Bill Type</label>
                                <select name="Billtype" value={formData.Billtype} onChange={handleChange} className={inputClass}>
                                    <option value="">Select</option>
                                    <option value="Admission">Admission</option>
                                    <option value="Re-Admission">Re-Admission</option>
                                    <option value="Renewal">Renewal</option>
                                </select>
                            </div>
                            <div className="space-y-1">
                                <label className={labelClass}>Plan Type</label>
                                <select name="PlanType" value={formData.PlanType} onChange={handleChange} className={inputClass}>
                                    <option value="" disabled hidden>Select Plan</option>
                                    {plans.map(p => <option key={p} value={p}>{p}</option>)}
                                </select>
                            </div>
                            <div className="space-y-1">
                                <label className={labelClass}>Duration</label>
                                <select name="PlanPeriod" value={formData.PlanPeriod} onChange={handleChange} className={inputClass}>
                                    <option value="" disabled hidden>Select Duration</option>
                                    {formData.PlanType && pricingMatrix[formData.PlanType] ? (
                                        Object.keys(pricingMatrix[formData.PlanType]).map(p => (
                                            <option key={p} value={p}>{p}</option>
                                        ))
                                    ) : (
                                        <option value="" disabled>Select a Plan first</option>
                                    )}
                                </select>
                            </div>
                            <div className="space-y-1">
                                <label className={labelClass}>Last Payment Date</label>
                                <input type="date" name="LastPaymentDate" value={formData.LastPaymentDate} onChange={handleChange} className={inputClass} />
                            </div>
                            <div className="space-y-1">
                                <label className={labelClass}>Next Due Date</label>
                                <input type="date" name="NextDuedate" value={formData.NextDuedate} onChange={handleChange} className={inputClass} />
                            </div>
                            <div className="space-y-1">
                                <label className={labelClass}>Membership Expiry Date</label>
                                <input type="date" name="MembershipExpiryDate" value={formData.MembershipExpiryDate} onChange={handleChange} className={inputClass} />
                            </div>
                            <div className="space-y-1">
                                <label className={labelClass}>Amount Paid (₹)</label>
                                <input type="number" name="LastPaymentAmount" value={formData.LastPaymentAmount} onChange={handleChange} min="0" max="999999" className={inputClass} onWheel={(e) => e.target.blur()} />
                            </div>
                            <div className="space-y-1">
                                <label className={labelClass}>Renewal Receipt No.</label>
                                <input type="number" name="RenewalReceiptNumber" value={formData.RenewalReceiptNumber} onChange={handleChange} min="0" max="999999999" className={inputClass} onWheel={(e) => e.target.blur()} />
                            </div>
                        </div>
                    </div>

                    {/* Additional */}
                    <div>
                        <h3 className="text-sm font-semibold text-primary uppercase tracking-wider mb-3 border-b border-zinc-100 dark:border-zinc-800 pb-2">Additional</h3>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                            <div className="space-y-1">
                                <label className={labelClass}>Remark</label>
                                <textarea name="Remark" value={formData.Remark} onChange={handleChange} rows={2} maxLength="200" className={inputClass} />
                            </div>
                        </div>
                    </div>

                    <div className="sticky bottom-0 bg-white dark:bg-zinc-900 pt-4 border-t border-zinc-200 dark:border-zinc-800 flex justify-end gap-3">
                        <button type="button" onClick={onClose} className="px-4 py-2 rounded-lg border border-zinc-200 dark:border-zinc-700 hover:bg-zinc-50 dark:hover:bg-zinc-800 text-zinc-700 dark:text-zinc-300 font-medium transition-colors">
                            Cancel
                        </button>
                        <button type="submit" disabled={loading} className="px-4 py-2 rounded-lg bg-primary hover:bg-primary/90 text-white font-medium flex items-center gap-2 transition-colors disabled:opacity-50">
                            {loading ? 'Saving...' : <><Save size={18} /> Save Member</>}
                        </button>
                    </div>
                </form>
            </div>
        </div>
    );
}
