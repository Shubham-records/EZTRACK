"use client";
import React, { useState, useEffect } from 'react';
import { addMonths, addYears, addDays, subDays, format, parse } from 'date-fns';
import { useToast } from "@/context/ToastContext";
import { api } from '@/lib/api';
import PassportPhotoPicker from '@/components/PassportPhotoPicker';
import BillingSuccessModal from './components/BillingSuccessModal';
import SettingsLoadError from './components/SettingsLoadError';
import { BillDiscountSummary, toMoney, usePaidFollow, PaidError } from './components/DiscountFields';
import {
  validateContactFields, loadPricingAndSettings,
  computeBasePrice, computePtAmount, computeTotal, buildMembershipInvoiceItems,
  inputStyle, labelStyle, selectStyle,
} from './utils/formHelpers';
import { blobToPdfImageDataUrl } from './utils/whatsappShare';

// The duplicate search API needs text; form fields can hold numbers.
const toStrOrNull = (v) => (v === null || v === undefined || v === '' ? null : String(v));

function DuplicateModal({ isOpen, onClose, onContinue, duplicates }) {
  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-4">
      <div className="bg-white dark:bg-zinc-900 rounded-xl shadow-2xl w-full max-w-2xl overflow-hidden border border-zinc-200 dark:border-zinc-800">
        <div className="p-6 border-b border-zinc-100 dark:border-zinc-800">
          <h2 className="text-xl font-bold text-zinc-900 dark:text-white flex items-center gap-2">
            <span className="text-amber-500">⚠️</span> Potential Duplicate Members
          </h2>
          <p className="text-sm text-zinc-500 mt-1">
            We found existing members with similar details. Please review before proceeding.
          </p>
        </div>

        <div className="p-6 max-h-[60vh] overflow-y-auto space-y-4">
          {duplicates.map((member) => (
            <div key={member.id} className="p-4 bg-zinc-50 dark:bg-zinc-800/50 rounded-lg border border-zinc-100 dark:border-zinc-800">
              <div className="flex justify-between items-start mb-2">
                <div>
                  <h3 className="font-bold text-zinc-900 dark:text-white">{member.Name}</h3>
                  <p className="text-xs text-zinc-500">ID: {member.MembershipReceiptnumber}</p>
                </div>
                <span className={`px-2 py-1 rounded text-xs font-bold ${member.computed_status === 'Active' ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700'}`}>
                  {member.computed_status}
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2 text-sm text-zinc-600 dark:text-zinc-400">
                <p>📞 {member.Mobile}</p>
                <p>💬 {member.Whatsapp}</p>
                {member.Aadhaar && <p>🆔 {member.Aadhaar}</p>}
                <p>📅 Joined: {member.DateOfJoining}</p>
              </div>
            </div>
          ))}
        </div>

        <div className="p-6 border-t border-zinc-100 dark:border-zinc-800 flex justify-end gap-3 bg-zinc-50 dark:bg-zinc-900/50">
          <button
            onClick={onClose}
            className="px-4 py-2 text-zinc-700 dark:text-zinc-300 font-medium hover:bg-zinc-200 dark:hover:bg-zinc-800 rounded-lg transition-colors"
          >
            Cancel & Review
          </button>
          <button
            onClick={onContinue}
            className="px-4 py-2 bg-primary hover:bg-teal-700 text-white font-bold rounded-lg shadow-lg shadow-primary/20 transition-all transform hover:-translate-y-0.5"
          >
            Continue Anyway
          </button>
        </div>
      </div>
    </div>
  );
}

export default function NewAdmission() {
  const { showToast } = useToast();
  const [loading, setLoading] = useState(false);
  const [clientNumber, setClientNumber] = useState(null);
  const [imageFile, setImageFile] = useState(null);
  const [imagePreview, setImagePreview] = useState(null);
  const [formData, setFormData] = useState({
    Name: '',
    MembershipReceiptnumber: null,
    Gender: '',
    Age: null,
    height: null,
    weight: null,
    DateOfJoining: format(new Date(), 'yyyy-MM-dd'),
    DateOfReJoin: '',
    Billtype: '',
    Address: '',
    Whatsapp: null,
    PlanPeriod: '',
    PlanType: '',
    computed_status: '',
    MembershipExpiryDate: '',
    LastPaymentDate: '',
    NextDuedate: '',
    LastPaymentAmount: null,
    RenewalReceiptNumber: null,
    Aadhaar: null,
    Remark: '',
    Mobile: null,
    agreeTerms: true,
    admissionPrice: 0,
    extraAmount: 0,
    paymentMode: 'CASH',
    paidAmount: null,
    ptPlanType: '',
    ptAmount: 0,
  });

  const [showDuplicateModal, setShowDuplicateModal] = useState(false);
  const [duplicates, setDuplicates] = useState([]);
  const [plans, setPlans] = useState([]);
  const [pricingMatrix, setPricingMatrix] = useState({});
  const [applyAdmissionFee, setApplyAdmissionFee] = useState(true);
  const [ptPricingMatrix, setPtPricingMatrix] = useState({});
  const [ptPlans, setPtPlans] = useState([]);
  const [enablePersonalTraining, setEnablePersonalTraining] = useState(false);
  const [gymSettings, setGymSettings] = useState(null);
  // 'loading', 'ready' or 'error'. No bill until the settings and prices load.
  const [settingsState, setSettingsState] = useState('loading');
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [termsPoints, setTermsPoints] = useState([]);
  const [countryCode, setCountryCode] = useState('+91');
  const [successModalData, setSuccessModalData] = useState(null);
  const paidFollow = usePaidFollow();
  const paidError = paidFollow.error(formData.LastPaymentAmount, formData.paidAmount);

  useEffect(() => {
    const init = async () => {
      const { pricingMatrix: pm, plans: pList, ptPricingMatrix: ptpm, ptPlans: ptList, settings } = await loadPricingAndSettings();
      if (pm) setPricingMatrix(pm);
      if (pList) setPlans(pList);
      if (ptpm) setPtPricingMatrix(ptpm);
      if (ptList) setPtPlans(ptList);
      if (settings) {
        setGymSettings(settings);
        setFormData(prev => ({ ...prev, admissionPrice: settings.admissionFee }));
        if (settings.enablePersonalTraining) setEnablePersonalTraining(true);
      }
      setSettingsState(settings ? 'ready' : 'error');

      try {
        const resTerms = await api.get('/api/terms?appliesTo=Admission');
        if (resTerms.ok) setTermsPoints(resTerms.data);
      } catch (e) { console.error('Failed to load terms', e); }

      try {
        const resBd = await api.get('/api/branch-details');
        if (resBd.ok) {
          const bdData = resBd.data;
          if (bdData.phoneCountryCode) setCountryCode(bdData.phoneCountryCode);
        }
      } catch (e) { console.error('Failed to load branch details', e); }
    };
    init();
  }, [loadAttempt]);

  useEffect(() => {
    const { total } = computeTotal({ ...formData, extraAmount: 0 }, pricingMatrix, ptPricingMatrix, { applyAdmissionFee });
    setFormData(prev => paidFollow.withTotal(prev, total));
  }, [formData.PlanType, formData.PlanPeriod, formData.admissionPrice, applyAdmissionFee, formData.ptPlanType, formData.ptAmount, pricingMatrix, ptPricingMatrix]);

  useEffect(() => {
    const pt = computePtAmount(formData, ptPricingMatrix);
    setFormData(prev => ({ ...prev, ptAmount: pt }));
  }, [formData.ptPlanType, formData.PlanPeriod, ptPricingMatrix]);

  const fetchClientNumber = async () => {
    try {
      const response = await api.get('/api/members/generate-client-number');
      if (!response.ok) throw new Error(`Failed to generate client number`);
      const data = response.data;
      setClientNumber(data.clientNumber);
      setFormData(prev => ({ ...prev, MembershipReceiptnumber: data.clientNumber }));
    } catch (error) {
      showToast(error.message, 'error');
    }
  };

  useEffect(() => {
    fetchClientNumber();
  }, []);

  // Auto-disable admission fee when Daily plan is selected
  useEffect(() => {
    if (formData.PlanPeriod === 'Daily') {
      setApplyAdmissionFee(false);
    } else if (formData.PlanPeriod && formData.PlanPeriod !== 'Daily') {
      // Re-enable when switching away from Daily
      setApplyAdmissionFee(true);
    }
  }, [formData.PlanPeriod]);

  useEffect(() => {
    if (formData.PlanPeriod && formData.DateOfJoining && gymSettings) updateExpiryDate();
  }, [formData.PlanPeriod, formData.DateOfJoining, gymSettings]);

  const handleInputChange = (e) => {
    const { name, value, type } = e.target;
    if (name === 'paidAmount') paidFollow.typed(value);
    let newValue = type === 'checkbox' ? e.target.checked : value;
    const intFields = ['MembershipReceiptnumber', 'Age', 'weight', 'Mobile', 'Whatsapp', 'Aadhaar', 'LastPaymentAmount', 'RenewalReceiptNumber'];
    const floatFields = ['height', 'admissionPrice', 'extraAmount', 'paidAmount'];
    if (intFields.includes(name)) newValue = value === '' ? null : parseInt(value, 10);
    else if (floatFields.includes(name)) newValue = value === '' ? null : parseFloat(value);

    // Auto-fill WhatsApp from Mobile if WhatsApp hasn't been customized yet
    if (name === 'Mobile') {
      setFormData(prev => {
        const prevMobile = prev.Mobile;
        const whatsappUnchanged = !prev.Whatsapp || prev.Whatsapp === prevMobile;
        return {
          ...prev,
          Mobile: newValue,
          ...(whatsappUnchanged ? { Whatsapp: newValue } : {}),
        };
      });
      return;
    }

    setFormData(prev => ({ ...prev, [name]: newValue }));
  };

  const updateExpiryDate = () => {
    if (!gymSettings) return;
    const joinDate = parse(formData.DateOfJoining, 'yyyy-MM-dd', new Date());
    let expiryDate = joinDate;
    switch (formData.PlanPeriod) {
      case 'Monthly': expiryDate = subDays(addMonths(joinDate, 1), 1); break;
      case 'Quaterly': expiryDate = subDays(addMonths(joinDate, 3), 1); break;
      case 'HalfYearly': expiryDate = subDays(addMonths(joinDate, 6), 1); break;
      case 'Yearly': expiryDate = subDays(addYears(joinDate, 1), 1); break;
      case 'Daily': expiryDate = joinDate; break;
    }

    const isDaily = formData.PlanPeriod === 'Daily';
    const nextDueDate = isDaily ? addDays(expiryDate, 1) : expiryDate;

    let admissionExpiryDate = '';
    if (!isDaily) {
      const days = parseInt(gymSettings.admissionExpiryDays, 10);
      admissionExpiryDate = format(addDays(nextDueDate, days), 'yyyy-MM-dd');
    }

    setFormData(prev => ({
      ...prev,
      MembershipExpiryDate: admissionExpiryDate,
      NextDuedate: format(nextDueDate, 'yyyy-MM-dd'),
    }));
  };

  const buildAdmissionInvoiceData = (responseData) => {
    const hasMatrixPrice = Boolean(
      formData.PlanType && formData.PlanPeriod && pricingMatrix?.[formData.PlanType]?.[formData.PlanPeriod]
    );
    const planListPrice = hasMatrixPrice ? computeBasePrice(formData, pricingMatrix) : 0;
    const admFee = applyAdmissionFee ? (parseFloat(formData.admissionPrice) || 0) : 0;
    const extraAmt = parseFloat(formData.extraAmount) || 0;
    const ptAmt = formData.ptPlanType ? (parseFloat(formData.ptAmount) || 0) : 0;
    const { items, subTotal, discount } = buildMembershipInvoiceItems({
      planType: formData.PlanType,
      planPeriod: formData.PlanPeriod,
      planListPrice,
      admissionFee: admFee,
      isReAdmission: false,
      extraAmount: extraAmt,
      ptPlanType: formData.ptPlanType,
      ptPlanPeriod: formData.ptPlanType ? formData.PlanPeriod : '',
      ptAmount: ptAmt,
      total: formData.LastPaymentAmount,
    });

    return {
      ...formData,
      ...responseData,
      memberId: responseData?.id || null,
      // Receipt number comes from the invoice id (same as the Invoices page), not the member id.
      id: responseData?.latestInvoiceId || responseData?.id,
      createdBy: responseData?.latestInvoiceCreatedBy || responseData?.createdBy || null,
      gstPercent: responseData?.latestInvoiceGstPercent ?? null,
      gstAmount: responseData?.latestInvoiceGstAmount ?? null,
      customerName: formData.Name,
      customerWhatsapp: formData.Whatsapp,
      customerPhone: formData.Mobile,
      customerAddress: formData.Address,
      gender: formData.Gender,
      age: formData.Age,
      Aadhaar: responseData?.Aadhaar || formData.Aadhaar,
      clientNumber: responseData?.MembershipReceiptnumber ?? formData.MembershipReceiptnumber,
      invoiceDate: formData.DateOfJoining,
      subTotal,
      discount,
      total: formData.LastPaymentAmount,
      paidAmount: toMoney(formData.paidAmount),
      billType: 'Admission',
      planType: formData.PlanType,
      planPeriod: formData.PlanPeriod,
      dateOfJoining: formData.DateOfJoining,
      expiryDate: formData.MembershipExpiryDate || responseData?.admission_expiry_date,
      nextDueDate: formData.NextDuedate,
      ptPlanType: formData.ptPlanType || null,
      ptPlanPeriod: formData.ptPlanType ? formData.PlanPeriod : null,
      hasImage: Boolean(imageFile || responseData?.hasImage),
      memberPhotoBase64: responseData?._localPhotoBase64 || null,
      paymentMode: formData.paymentMode || 'CASH',
      status: (formData.LastPaymentAmount || 0) - (formData.paidAmount || 0) > 0 ? 'PARTIAL' : 'PAID',
      items,
    };
  };

  const resetForm = () => {
    paidFollow.reset();
    setImageFile(null);
    setImagePreview(null);
    setApplyAdmissionFee(true);
    setDuplicates([]);
    setShowDuplicateModal(false);
    setFormData({
      Name: '',
      MembershipReceiptnumber: null,
      Gender: '',
      Age: null,
      height: null,
      weight: null,
      DateOfJoining: format(new Date(), 'yyyy-MM-dd'),
      DateOfReJoin: '',
      Billtype: '',
      Address: '',
      Whatsapp: null,
      PlanPeriod: '',
      PlanType: '',
      computed_status: '',
      MembershipExpiryDate: '',
      LastPaymentDate: '',
      NextDuedate: '',
      LastPaymentAmount: null,
      RenewalReceiptNumber: null,
      Aadhaar: null,
      Remark: '',
      Mobile: null,
      agreeTerms: true,
      admissionPrice: gymSettings.admissionFee,
      extraAmount: 0,
      paymentMode: 'CASH',
      paidAmount: null,
      ptPlanType: '',
      ptAmount: 0,
    });
    fetchClientNumber();
  };

  const submitAdmission = async () => {
    setLoading(true);
    try {
      const requiredFields = ['Name', 'MembershipReceiptnumber', 'Gender', 'Age', 'DateOfJoining', 'PlanPeriod', 'PlanType'];
      for (let field of requiredFields) {
        if (!formData[field]) throw new Error(`${field} is required.`);
      }
      validateContactFields(formData);
      if (paidError) throw new Error(paidError);

      const hasMatrixPrice = Boolean(
        formData.PlanType && formData.PlanPeriod && pricingMatrix?.[formData.PlanType]?.[formData.PlanPeriod]
      );
      const planListPrice = hasMatrixPrice ? computeBasePrice(formData, pricingMatrix) : null;
      const response = await api.post('/api/members', {
        ...formData,
        paidAmount: toMoney(formData.paidAmount),
        admissionPrice: applyAdmissionFee ? (parseFloat(formData.admissionPrice) || 0) : 0,
        ptPlanPeriod: formData.ptPlanType ? formData.PlanPeriod : null,
        ...(planListPrice !== null ? { planListPrice } : {}),
        Billtype: 'Admission',
        LastPaymentDate: formData.DateOfJoining,
      });

      const responseData = response.data;
      if (!response.ok) throw new Error(api.extractErrorMessage(responseData, `Failed to save admission`));

      if (imageFile && responseData?.id) {
        try {
          await api.uploadFile(`/api/members/${responseData.id}/image`, imageFile);
        } catch (imgErr) {
          console.error('Admission photo upload failed', imgErr);
        }
        responseData._localPhotoBase64 = await blobToPdfImageDataUrl(imageFile);
      }

      return responseData;
    } catch (error) {
      showToast(error.message, 'error');
      return null;
    } finally {
      setLoading(false);
    }
  };

  const completeAdmissionSave = async () => {
    const inv = await submitAdmission();
    if (inv) {
      showToast('Admission saved successfully!', 'success');
      const newInvoiceId = inv.latestInvoiceId || inv.id;
      if (newInvoiceId) sessionStorage.setItem('highlightInvoiceId', newInvoiceId);
      setSuccessModalData({
        invoicePayload: buildAdmissionInvoiceData(inv),
        phone: formData.Whatsapp || formData.Mobile || '',
        memberName: formData.Name,
        amount: formData.LastPaymentAmount,
      });
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (settingsState !== 'ready') return;
    try {
      setLoading(true);
      const dupRes = await api.post('/api/members/search-duplicates', { Name: formData.Name, Mobile: toStrOrNull(formData.Mobile), Whatsapp: toStrOrNull(formData.Whatsapp), Aadhaar: toStrOrNull(formData.Aadhaar) });
      if (dupRes.ok) {
        const potentialDuplicates = dupRes.data;
        if (potentialDuplicates.length > 0) {
          setDuplicates(potentialDuplicates);
          setShowDuplicateModal(true);
          setLoading(false);
          return;
        }
      }
    } catch (error) {
      console.error('Duplicate check failed', error);
    }
    await completeAdmissionSave();
  };

  return (
    <div className="relative bg-surface-light dark:bg-surface-dark p-8 rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm mx-auto">
      {(loading || settingsState === 'loading') && (
        <div className="absolute inset-0 bg-white/60 dark:bg-zinc-950/60 backdrop-blur-sm z-[999] flex flex-col items-center justify-center rounded-xl">
          <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-primary mb-3"></div>
          <span className="text-sm font-semibold text-zinc-700 dark:text-zinc-300">{loading ? 'Saving admission...' : 'Loading gym settings...'}</span>
        </div>
      )}
      <form autoComplete="off" onSubmit={handleSubmit} className="space-y-6">
        <div className="flex justify-between items-center border-b border-zinc-100 dark:border-zinc-800 pb-4 mb-6">
          <h1 className="text-2xl font-bold text-zinc-900 dark:text-white">New Admission</h1>
          <div className="bg-zinc-100 dark:bg-zinc-800 px-4 py-2 rounded-lg">
            <span className="text-xs font-bold text-zinc-500 uppercase mr-2">Client No</span>
            <span className="text-xl font-bold text-primary">{clientNumber}</span>
          </div>
        </div>

        {settingsState === 'error' && (
          <SettingsLoadError onRetry={() => { setSettingsState('loading'); setLoadAttempt(n => n + 1); }} />
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <div className="col-span-1 md:col-span-2 flex flex-col sm:flex-row gap-6 items-start">
            <div className="shrink-0">
              <PassportPhotoPicker
                value={imagePreview}
                name={formData.Name}
                onSelect={(file) => {
                  setImageFile(file);
                  setImagePreview(URL.createObjectURL(file));
                }}
                onRemove={() => {
                  setImageFile(null);
                  setImagePreview(null);
                }}
                testId="admission-photo-picker"
              />
            </div>
            <div className="flex-1 w-full">
              <label className={labelStyle}>Full Name <span className="text-rose-500">*</span></label>
              <input type="text" name="Name" value={formData.Name} onChange={handleInputChange} placeholder="John Doe" className={inputStyle} required pattern="^[A-Za-z\s]{2,50}$" title="Name must contain between 2 and 50 letters (letters and spaces only)" maxLength="50" />
            </div>
          </div>

          <div>
            <label className={labelStyle}>Gender</label>
            <select name="Gender" value={formData.Gender} onChange={handleInputChange} className={selectStyle} required>
              <option value="" disabled hidden>Select Gender</option>
              <option value="M">Male</option>
              <option value="F">Female</option>
              <option value="O">Other</option>
            </select>
          </div>

          <div className="grid grid-cols-3 gap-4">
            <div>
              <label className={labelStyle}>Age <span className="text-rose-500">*</span></label>
              <input type="number" name="Age" value={formData.Age || ''} onChange={handleInputChange} className={inputStyle} required min="1" max="120" onWheel={(e) => e.target.blur()} />
            </div>
            <div>
              <label className={labelStyle}>Height (ft)</label>
              <input type="number" step="0.1" name="height" value={formData.height || ''} onChange={handleInputChange} className={inputStyle} required min="1" max="10" onWheel={(e) => e.target.blur()} />
            </div>
            <div>
              <label className={labelStyle}>Weight (kg)</label>
              <input type="number" name="weight" value={formData.weight || ''} onChange={handleInputChange} className={inputStyle} required min="1" max="500" onWheel={(e) => e.target.blur()} />
            </div>
          </div>

          <div className="col-span-1 md:col-span-2">
            <label className={labelStyle}>Address</label>
            <textarea name="Address" value={formData.Address} onChange={handleInputChange} placeholder="Enter address..." className={inputStyle} rows="2" maxLength="150" required></textarea>
          </div>

          <div>
            <label className={labelStyle}>Aadhaar Number</label>
            <input type="text" name="Aadhaar" value={formData.Aadhaar || ''} onChange={handleInputChange} className={inputStyle} pattern="[0-9]{12}" title="Aadhaar must be exactly 12 digits" maxLength="12" />
          </div>
          <div>
            <label className={labelStyle}>Mobile No <span className="text-rose-500">*</span></label>
            <div className="flex">
              <span className="inline-flex items-center px-3 bg-zinc-100 dark:bg-zinc-700 border border-r-0 border-zinc-200 dark:border-zinc-700 rounded-l-lg text-sm text-zinc-500 dark:text-zinc-300">{countryCode}</span>
              <input type="tel" name="Mobile" value={formData.Mobile || ''} onChange={handleInputChange} className={inputStyle + ' rounded-l-none'} required pattern="[0-9]{10}" title="Mobile must be exactly 10 digits" maxLength="10" />
            </div>
          </div>
          <div>
            <label className={labelStyle}>WhatsApp No <span className="text-rose-500">*</span></label>
            <div className="flex">
              <span className="inline-flex items-center px-3 bg-zinc-100 dark:bg-zinc-700 border border-r-0 border-zinc-200 dark:border-zinc-700 rounded-l-lg text-sm text-zinc-500 dark:text-zinc-300">{countryCode}</span>
              <input type="tel" name="Whatsapp" value={formData.Whatsapp || ''} onChange={handleInputChange} className={inputStyle + ' rounded-l-none'} required pattern="[0-9]{10}" title="WhatsApp must be exactly 10 digits" maxLength="10" />
            </div>
          </div>
          <div>
            <label className={labelStyle}>Remark</label>
            <input type="text" name="Remark" value={formData.Remark} onChange={handleInputChange} className={inputStyle} maxLength="200" />
          </div>

          <div>
            <label className={labelStyle}>Gym Plan</label>
            <select name="PlanType" value={formData.PlanType} onChange={handleInputChange} className={selectStyle} required>
              <option value="" disabled hidden>Select Plan</option>
              {plans.map(plan => <option key={plan} value={plan}>{plan}</option>)}
            </select>
          </div>
          <div>
            <label className={labelStyle}>Duration</label>
            <select name="PlanPeriod" value={formData.PlanPeriod} onChange={handleInputChange} className={selectStyle} required>
              <option value="" disabled hidden>Select Duration</option>
              {formData.PlanType && pricingMatrix[formData.PlanType]
                ? Object.keys(pricingMatrix[formData.PlanType]).map(p => <option key={p} value={p}>{p}</option>)
                : <option value="" disabled>Select a Plan first</option>}
            </select>
          </div>

          <div className="grid grid-cols-2 gap-4 col-span-1 md:col-span-2">
            <div>
              <label className={labelStyle}>Join Date</label>
              <input type="date" name="DateOfJoining" value={formData.DateOfJoining} onChange={handleInputChange} className={inputStyle} required />
            </div>
            <div>
              <label className={labelStyle}>Admission Expiry Date</label>
              <input type="date" name="MembershipExpiryDate" value={formData.MembershipExpiryDate} readOnly className={`${inputStyle} bg-zinc-50 dark:bg-zinc-900 cursor-not-allowed`} />
            </div>
          </div>

          {enablePersonalTraining && ptPlans.length > 0 && (
            <div className="col-span-1 md:col-span-2 grid grid-cols-2 md:grid-cols-3 gap-4 items-end">
              <div>
                <label className={labelStyle}>Personal Training</label>
                <select value={formData.ptPlanType || ''} onChange={(e) => setFormData(prev => ({ ...prev, ptPlanType: e.target.value }))} className={selectStyle}>
                  <option value="">None</option>
                  {ptPlans.map(p => <option key={p} value={p}>{p}</option>)}
                </select>
              </div>
            </div>
          )}

          <div className="md:col-span-3 mt-4 bg-zinc-50 dark:bg-zinc-900 rounded-lg p-4 border border-zinc-200 dark:border-zinc-700">
            <h3 className="text-sm font-bold text-zinc-900 dark:text-white uppercase tracking-wider mb-4 border-b border-zinc-200 dark:border-zinc-700 pb-2">Bill Summary</h3>
            <div className="space-y-3 text-sm">
              <div className="flex justify-between items-center">
                <span className="text-zinc-600 dark:text-zinc-400">Base Plan Price ({formData.PlanType} - {formData.PlanPeriod})</span>
                <span className="font-medium">₹{computeBasePrice(formData, pricingMatrix).toLocaleString()}</span>
              </div>
              <div className="flex justify-between items-center group">
                <span className="text-zinc-600 dark:text-zinc-400">Admission Fee</span>
                <div className="flex items-center gap-2">
                  <div className="flex items-center gap-2 mr-2">
                    <input type="checkbox" checked={applyAdmissionFee} onChange={(e) => setApplyAdmissionFee(e.target.checked)} className="w-4 h-4 text-primary rounded focus:ring-primary" />
                    <span className="text-xs text-zinc-500">Apply</span>
                  </div>
                  <span className="hidden sm:inline text-zinc-400 text-xs mr-2">Editable</span>
                  <input type="number" name="admissionPrice" value={formData.admissionPrice} onChange={handleInputChange} className={`w-24 text-right bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded px-2 py-1 text-sm focus:ring-1 focus:ring-primary outline-none ${!applyAdmissionFee && 'opacity-50'}`} min="0" max="99999999" disabled={!applyAdmissionFee} onWheel={(e) => e.target.blur()} />
                </div>
              </div>
              {formData.ptPlanType && formData.ptAmount > 0 && (
                <div className="flex justify-between items-center">
                  <span className="text-zinc-600 dark:text-zinc-400">🏋️ Personal Training ({formData.ptPlanType})</span>
                  <span className="font-medium">₹{parseFloat(formData.ptAmount).toLocaleString()}</span>
                </div>
              )}
              <div className="pt-3 border-t border-zinc-200 dark:border-zinc-700 space-y-3">
                <div className="flex justify-between items-center">
                  <span className="font-bold text-zinc-900 dark:text-white">Total Payable</span>
                  <div className="flex items-center gap-2">
                    <span className="text-zinc-400 text-xs">Editable</span>
                    <input
                      type="number"
                      name="LastPaymentAmount"
                      value={formData.LastPaymentAmount ?? ''}
                      onChange={(e) => {
                        const val = e.target.value;
                        setFormData(prev => paidFollow.withTotal(prev, val));
                      }}
                      className="w-28 text-right font-bold text-lg text-primary bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded px-2 py-1 focus:ring-1 focus:ring-primary outline-none"
                      min="0"
                      max="99999999"
                      onWheel={(e) => e.target.blur()}
                    />
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-bold text-zinc-500 uppercase mb-1">Paid Amount</label>
                    <input type="number" name="paidAmount" value={formData.paidAmount === null ? '' : formData.paidAmount} onChange={handleInputChange} className={inputStyle} min="0" max="99999999" onWheel={(e) => e.target.blur()} />
                    <PaidError text={paidError} />
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-zinc-500 uppercase mb-1">Payment Mode</label>
                    <select name="paymentMode" value={formData.paymentMode} onChange={handleInputChange} className={selectStyle}>
                      <option value="CASH">Cash</option>
                      <option value="UPI">UPI</option>
                      <option value="CARD">Card</option>
                      <option value="BANK">Bank Transfer</option>
                    </select>
                  </div>
                </div>
                <BillDiscountSummary
                  planPrice={computeBasePrice(formData, pricingMatrix)}
                  subtotal={
                    computeBasePrice(formData, pricingMatrix)
                    + (applyAdmissionFee ? (parseFloat(formData.admissionPrice) || 0) : 0)
                    + (parseFloat(formData.extraAmount) || 0)
                    + (formData.ptPlanType ? (parseFloat(formData.ptAmount) || 0) : 0)
                  }
                  total={formData.LastPaymentAmount}
                  paid={formData.paidAmount}
                  onTotalChange={(val) => setFormData(prev => paidFollow.withTotal(prev, val))}
                />
              </div>
            </div>
          </div>
        </div>

        {termsPoints.length > 0 && (
          <div className="bg-zinc-50 dark:bg-zinc-800/80 p-5 rounded-xl border border-zinc-200 dark:border-zinc-700 mt-6">
            <h3 className="text-sm font-bold text-zinc-900 dark:text-white mb-3">Terms & Conditions</h3>
            <div className="space-y-2 mb-4">
              {termsPoints.map((term) => (
                <div key={term.id} className="flex gap-2 text-sm text-zinc-600 dark:text-zinc-400">
                  <span className="whitespace-pre-wrap">{term.text}</span>
                </div>
              ))}
            </div>
            <div className="flex items-center gap-2 pt-3 border-t border-zinc-200 dark:border-zinc-700">
              <input type="checkbox" id="agreeTerms" name="agreeTerms" checked={formData.agreeTerms} onChange={handleInputChange} className="w-5 h-5 text-primary rounded focus:ring-primary" required />
              <label htmlFor="agreeTerms" className="text-sm font-medium text-zinc-900 dark:text-white">I agree to the terms and conditions outlined above.</label>
            </div>
          </div>
        )}

        {termsPoints.length === 0 && (
          <div className="flex items-center gap-2 pt-4">
            <input type="checkbox" id="agreeTerms" name="agreeTerms" checked={formData.agreeTerms} onChange={handleInputChange} className="w-5 h-5 text-primary rounded focus:ring-primary" required />
            <label htmlFor="agreeTerms" className="text-sm text-zinc-600 dark:text-zinc-400">I agree to the terms and conditions.</label>
          </div>
        )}

        <div className="mt-4">
          <button
            type="submit"
            disabled={loading || settingsState !== 'ready'}
            aria-label="Confirm"
            data-testid="billing-confirm-btn"
            className="w-full bg-primary hover:bg-teal-700 text-white font-bold py-4 rounded-xl shadow-lg shadow-primary/20 transition-all transform hover:-translate-y-0.5 flex items-center justify-center gap-2 disabled:opacity-50"
          >
            {loading ? 'Saving...' : 'Confirm'}
          </button>
        </div>
      </form>

      <DuplicateModal
        isOpen={showDuplicateModal}
        onClose={() => setShowDuplicateModal(false)}
        onContinue={() => { setShowDuplicateModal(false); completeAdmissionSave(); }}
        duplicates={duplicates}
      />

      <BillingSuccessModal
        isOpen={!!successModalData}
        onClose={() => {
          setSuccessModalData(null);
          resetForm();
        }}
        invoicePayload={successModalData?.invoicePayload}
        gymSettings={gymSettings}
        termsPoints={termsPoints}
        phone={successModalData?.phone}
        templateType="Admission"
        memberName={successModalData?.memberName}
        amount={successModalData?.amount}
      />
    </div>
  );
}
