"use client";
import React, { useState, useEffect } from 'react';
import { addMonths, addYears, addDays, subDays, format, parse, parseISO } from 'date-fns';
import { useToast } from "@/context/ToastContext";
import { api } from '@/lib/api';
import PassportPhotoPicker from '@/components/PassportPhotoPicker';
import BillingSuccessModal from './components/BillingSuccessModal';
import { replyGst } from './utils/autoBillSend';
import SettingsLoadError from './components/SettingsLoadError';
import { BillDiscountSummary, toMoney, usePaidFollow, PaidError } from './components/DiscountFields';
import {
  loadPricingAndSettings,
  computeBasePrice, computePtAmount, computeTotal, buildMembershipInvoiceItems,
  inputStyle, labelStyle, selectStyle, parseApiDate, useLookupGuard,
} from './utils/formHelpers';
import { blobToPdfImageDataUrl } from './utils/whatsappShare';

export default function Renewal() {
  const { showToast } = useToast();
  const [loading, setLoading] = useState(false);
  const [clientNumber, setClientNumber] = useState('');
  const lookup = useLookupGuard();
  const [imageFile, setImageFile] = useState(null);
  const [imagePreview, setImagePreview] = useState(null);
  const [formData, setFormData] = useState({
    Name: '', MembershipReceiptnumber: '', LastPaymentDate: '', LastValidityDate: '', LastMembershipType: '',
    Mobile: '', PlanPeriod: '', PlanType: '', DateOfRenewal: format(new Date(), 'yyyy-MM-dd'),
    MembershipExpiryDate: '', NextDuedate: '', LastPaymentAmount: '', RenewalReceiptNumber: '', agreeTerms: false,
    LastExpiryDate: '',
    extraAmount: 0, paymentMode: 'CASH', paidAmount: null,
    ptPlanType: '', ptAmount: 0
  });

  const [plans, setPlans] = useState([]);
  const [pricingMatrix, setPricingMatrix] = useState({});
  const [ptPricingMatrix, setPtPricingMatrix] = useState({});
  const [ptPlans, setPtPlans] = useState([]);
  const [enablePersonalTraining, setEnablePersonalTraining] = useState(false);
  const [gymSettings, setGymSettings] = useState(null);
  // 'loading', 'ready' or 'error'. No bill until the settings and prices load.
  const [settingsState, setSettingsState] = useState('loading');
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [termsPoints, setTermsPoints] = useState([]);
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
        if (settings.enablePersonalTraining) setEnablePersonalTraining(true);
      }
      // A lookup before this point can give a total of 0.
      setSettingsState(settings ? 'ready' : 'error');

      try {
        const resTerms = await api.get('/api/terms?appliesTo=Renewal');
        if (resTerms.ok) setTermsPoints(resTerms.data);
      } catch (e) {
        console.error('Failed to load terms', e);
      }
    };
    init();
  }, [loadAttempt]);

  useEffect(() => {
    const { total } = computeTotal({ ...formData, extraAmount: 0 }, pricingMatrix, ptPricingMatrix, { applyAdmissionFee: false });
    setFormData(prev => paidFollow.withTotal(prev, total));
  }, [formData.PlanType, formData.PlanPeriod, formData.ptPlanType, formData.ptAmount, pricingMatrix, ptPricingMatrix]);

  useEffect(() => {
    const pt = computePtAmount(formData, ptPricingMatrix);
    setFormData(prev => ({ ...prev, ptAmount: pt }));
  }, [formData.ptPlanType, formData.PlanPeriod, ptPricingMatrix]);

  const handleInputChange = (e) => {
    const { name, value, type, checked } = e.target;
    if (name === 'paidAmount') paidFollow.typed(value);
    setFormData(prev => ({ ...prev, [name]: type === 'checkbox' ? checked : value }));
  };

  const fetchClientData = async ({ fromBlur = false } = {}) => {
    // Guard: don't fetch if clientNumber is empty or not a valid number
    if (!clientNumber || String(clientNumber).trim() === '' || isNaN(Number(clientNumber))) return;
    if (!lookup.start(clientNumber, fromBlur)) return;
    let found = false;
    try {

      const response = await api.get(`/api/members/client/${clientNumber}`);
      // A new lookup starts a new bill.
      paidFollow.reset();

      if (!response.ok) {
        if (response.status === 404) {
          setFormData({
            Name: '', MembershipReceiptnumber: '', LastPaymentDate: '', LastValidityDate: '', LastMembershipType: '',
            Mobile: '', PlanPeriod: '', PlanType: '', DateOfRenewal: format(new Date(), 'yyyy-MM-dd'),
            MembershipExpiryDate: '', NextDuedate: '', LastPaymentAmount: '', RenewalReceiptNumber: '', agreeTerms: false,
            LastExpiryDate: '',
            extraAmount: 0, paymentMode: 'CASH', paidAmount: null,
            ptPlanType: '', ptAmount: 0
          });
          throw new Error('Client not found');
        }
        throw new Error(`Failed to fetch client: ${response.status}`);
      }
      const data = response.data;
      found = true;
      showToast('Client found', 'success');
      setImageFile(null);
      setImagePreview(data.imageUrl || null);
      const dueDate = parseApiDate(data.NextDuedate);
      const lastExp = dueDate ? format(dueDate, 'yyyy-MM-dd') : '';
      setFormData(prev => ({
        ...prev,
        ...data,
        LastExpiryDate: lastExp,
        DateOfRenewal: '',
        MembershipExpiryDate: '',
        NextDuedate: '',
        admissionPrice: 0,
        extraAmount: 0,
        ptPlanType: '',
        ptAmount: 0
      }));

      try {
        const basePrice = computeBasePrice(data, pricingMatrix);
        const pt = computePtAmount(data, ptPricingMatrix);
        const total = basePrice + pt;
        setFormData(prev => ({ ...prev, LastPaymentAmount: total, paidAmount: total }));
      } catch (err) {
        console.debug('Could not compute total from client data yet', err);
      }
    } catch (error) {
      found = false;
      showToast(error.message, 'error');
    } finally {
      lookup.end(clientNumber, found);
    }
  };

  // Only reset form when clientNumber is explicitly cleared
  useEffect(() => {
    if (!clientNumber) {
      lookup.reset();
      paidFollow.reset();
      setImageFile(null);
      setImagePreview(null);
      setFormData({
        Name: '', MembershipReceiptnumber: '', LastPaymentDate: '', LastValidityDate: '', LastMembershipType: '',
        Mobile: '', PlanPeriod: '', PlanType: '', DateOfRenewal: format(new Date(), 'yyyy-MM-dd'),
        MembershipExpiryDate: '', NextDuedate: '', LastPaymentAmount: '', RenewalReceiptNumber: '', agreeTerms: false,
        LastExpiryDate: '',
        extraAmount: 0, paymentMode: 'CASH', paidAmount: null,
        ptPlanType: '', ptAmount: 0
      });
    }
    // NOTE: Do NOT auto-fetch on every clientNumber change — causes 422 on partial input.
    // Fetch only happens on onBlur or Enter key press.
  }, [clientNumber]);

  const updateExpiryDate = () => {
    if (!formData.DateOfRenewal || !gymSettings) return;
    const renewalDate = parse(formData.DateOfRenewal, 'yyyy-MM-dd', new Date());
    let expiryDate = renewalDate;
    switch (formData.PlanPeriod) {
      case 'Monthly': expiryDate = subDays(addMonths(renewalDate, 1), 1); break;
      case 'Quaterly': expiryDate = subDays(addMonths(renewalDate, 3), 1); break;
      case 'HalfYearly': expiryDate = subDays(addMonths(renewalDate, 6), 1); break;
      case 'Yearly': expiryDate = subDays(addYears(renewalDate, 1), 1); break;
      case 'Daily': expiryDate = renewalDate; break;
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
      NextDuedate: format(nextDueDate, 'yyyy-MM-dd')
    }));
  };

  useEffect(() => {
    if (formData.PlanPeriod && formData.DateOfRenewal && gymSettings) updateExpiryDate();
  }, [formData.PlanPeriod, formData.DateOfRenewal, gymSettings]);

  const buildRenewalInvoiceData = (responseData) => {
    const hasMatrixPrice = Boolean(
      formData.PlanType && formData.PlanPeriod && pricingMatrix?.[formData.PlanType]?.[formData.PlanPeriod]
    );
    const planListPrice = hasMatrixPrice ? computeBasePrice(formData, pricingMatrix) : 0;
    const extraAmt = parseFloat(formData.extraAmount) || 0;
    const ptAmt = formData.ptPlanType ? (parseFloat(formData.ptAmount) || 0) : 0;
    const { items, subTotal, discount } = buildMembershipInvoiceItems({
      planType: formData.PlanType,
      planPeriod: formData.PlanPeriod,
      planListPrice,
      admissionFee: 0,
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
      memberId: responseData?.id || formData.id || null,
      // Receipt number comes from the invoice id (same as the Invoices page), not the member id.
      id: responseData?.latestInvoiceId || responseData?.id,
      createdBy: responseData?.latestInvoiceCreatedBy || responseData?.createdBy || null,
      ...replyGst(responseData),
      // The member lookup can leave null in formData. Only the save reply counts.
      createdInvoiceId: responseData?.createdInvoiceId,
      customerName: formData.Name || responseData?.Name,
      customerWhatsapp: responseData?.Whatsapp || formData.Whatsapp,
      customerPhone: responseData?.Mobile || formData.Mobile,
      customerAddress: responseData?.Address || formData.Address,
      gender: responseData?.Gender || formData.Gender,
      age: responseData?.Age ?? formData.Age,
      Aadhaar: responseData?.Aadhaar || formData.Aadhaar,
      clientNumber: responseData?.MembershipReceiptnumber ?? formData.MembershipReceiptnumber,
      invoiceDate: formData.DateOfRenewal,
      subTotal,
      discount,
      total: formData.LastPaymentAmount,
      paidAmount: toMoney(formData.paidAmount),
      billType: 'Renewal',
      planType: formData.PlanType,
      planPeriod: formData.PlanPeriod,
      dateOfJoining: responseData?.DateOfJoining || formData.DateOfJoining,
      dateOfRenewal: formData.DateOfRenewal,
      expiryDate: formData.MembershipExpiryDate || responseData?.admission_expiry_date,
      nextDueDate: formData.NextDuedate,
      renewalReceiptNumber: formData.RenewalReceiptNumber || responseData?.RenewalReceiptNumber,
      ptPlanType: formData.ptPlanType || null,
      ptPlanPeriod: formData.ptPlanType ? formData.PlanPeriod : null,
      hasImage: Boolean(imageFile || imagePreview || responseData?.hasImage),
      memberPhotoBase64: responseData?._localPhotoBase64 || null,
      paymentMode: formData.paymentMode || 'CASH',
      status: (parseFloat(formData.LastPaymentAmount) || 0) - (parseFloat(formData.paidAmount) || 0) > 0 ? 'PARTIAL' : 'PAID',
      items,
    };
  };

  const resetForm = () => {
    paidFollow.reset();
    setClientNumber('');
    setImageFile(null);
    setImagePreview(null);
    setFormData({
      Name: '', MembershipReceiptnumber: '', LastPaymentDate: '', LastValidityDate: '', LastMembershipType: '',
      Mobile: '', PlanPeriod: '', PlanType: '', DateOfRenewal: format(new Date(), 'yyyy-MM-dd'),
      MembershipExpiryDate: '', NextDuedate: '', LastPaymentAmount: '', RenewalReceiptNumber: '', agreeTerms: false,
      LastExpiryDate: '',
      extraAmount: 0, paymentMode: 'CASH', paidAmount: null,
      ptPlanType: '', ptAmount: 0
    });
  };

  const submitRenewal = async (e) => {
    if (e) e.preventDefault();
    setLoading(true);
    try {

      if (!formData.MembershipReceiptnumber) throw new Error('Please search for a client first.');
      if (!formData.DateOfRenewal) throw new Error('Renewal Date is required.');
      if (!formData.PlanType) throw new Error('Plan is required.');
      if (!formData.PlanPeriod) throw new Error('Duration is required.');
      if (paidError) throw new Error(paidError);

      const hasMatrixPrice = Boolean(
        formData.PlanType && formData.PlanPeriod && pricingMatrix?.[formData.PlanType]?.[formData.PlanPeriod]
      );
      const planListPrice = hasMatrixPrice ? computeBasePrice(formData, pricingMatrix) : null;
      const payload = {
        ...formData,
        paidAmount: toMoney(formData.paidAmount),
        ptPlanPeriod: formData.ptPlanType ? formData.PlanPeriod : null,
        ...(planListPrice !== null ? { planListPrice } : {}),
        extraDays: 0,
        Billtype: 'Renewal',
        LastPaymentDate: formData.DateOfRenewal,
        DateOfReJoin: formData.DateOfRenewal,
        RenewalReceiptNumber: formData.RenewalReceiptNumber,
        termsAndConditions: termsPoints
      };

      const response = await api.post('/api/members/renewal', payload);

      const responseData = response.data;
      if (!response.ok) throw new Error(api.extractErrorMessage(responseData, `Failed to save renewal`));

      if (imageFile && responseData?.id) {
        try {
          await api.uploadFile(`/api/members/${responseData.id}/image`, imageFile);
        } catch (imgErr) {
          console.error('Renewal photo upload failed', imgErr);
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

  const handleSubmit = async (e) => {
    if (e) e.preventDefault();
    if (settingsState !== 'ready') return;
    const inv = await submitRenewal(e);
    if (inv) {
      showToast('Renewal saved successfully!', 'success');
      const newInvoiceId = inv.latestInvoiceId || inv.id;
      if (newInvoiceId) sessionStorage.setItem('highlightInvoiceId', newInvoiceId);
      setSuccessModalData({
        invoicePayload: buildRenewalInvoiceData(inv),
        phone: formData.Whatsapp || formData.Mobile || '',
        memberName: formData.Name,
        amount: formData.LastPaymentAmount,
      });
    }
  };

  return (
    <div className="relative bg-surface-light dark:bg-surface-dark p-8 rounded-xl border border-zinc-200 dark:border-zinc-800 shadow-sm mx-auto">
      {(loading || settingsState === 'loading') && (
        <div className="absolute inset-0 bg-white/60 dark:bg-zinc-950/60 backdrop-blur-sm z-[999] flex flex-col items-center justify-center rounded-xl">
          <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-primary mb-3"></div>
          <span className="text-sm font-semibold text-zinc-700 dark:text-zinc-300">{loading ? 'Processing renewal...' : 'Loading gym settings...'}</span>
        </div>
      )}
      <form autoComplete="off" onSubmit={handleSubmit} className="space-y-6">
        <div className="flex justify-between items-center border-b border-zinc-100 dark:border-zinc-800 pb-4 mb-6">
          <h1 className="text-2xl font-bold text-zinc-900 dark:text-white">Renewal</h1>
          <div className="bg-zinc-100 dark:bg-zinc-800 px-4 py-2 rounded-lg">
            <span className="text-xs font-bold text-zinc-500 uppercase mr-2">Info</span>
            <span className="text-sm font-bold text-zinc-700 dark:text-zinc-300">{formData.Name || 'Search User'}</span>
          </div>
        </div>

        {settingsState === 'error' && (
          <SettingsLoadError onRetry={() => { setSettingsState('loading'); setLoadAttempt(n => n + 1); }} />
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <div className="col-span-1 md:col-span-2">
            <label className={labelStyle}>Search Client by ID</label>
            <div className="flex gap-2">
              <input
                type="text"
                value={clientNumber}
                onChange={(e) => setClientNumber(e.target.value)}
                onBlur={() => fetchClientData({ fromBlur: true })}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); fetchClientData(); } }}
                placeholder="Enter Client ID and press Tab or Enter"
                disabled={settingsState !== 'ready'}
                className={inputStyle}
                maxLength="10"
              />
              <button
                type="button"
                onClick={() => fetchClientData()}
                disabled={settingsState !== 'ready'}
                className="px-4 py-2 bg-primary text-white rounded-lg text-sm font-bold hover:bg-teal-700 transition-colors whitespace-nowrap"
              >
                Search
              </button>
            </div>
            {formData.Name && (
              <div className="mt-3 p-3 bg-green-50 dark:bg-green-900/20 border border-green-200 dark:border-green-800 rounded-lg flex items-center gap-4">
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
                  testId="renewal-photo-picker"
                />
                <div>
                  <p className="font-bold text-green-800 dark:text-green-300 text-sm">✓ {formData.Name}</p>
                  <p className="text-xs text-green-600 dark:text-green-400">ID: {formData.MembershipReceiptnumber} · {formData.PlanType} {formData.PlanPeriod} · Last Due: {formData.LastExpiryDate || 'N/A'}</p>
                </div>
              </div>
            )}
          </div>

          <div>
            <label className={labelStyle}>Plan</label>
            <select name="PlanType" value={formData.PlanType} onChange={handleInputChange} className={selectStyle} required>
              <option value="" disabled hidden>Select Plan</option>
              {plans.map(plan => (
                <option key={plan} value={plan}>{plan}</option>
              ))}
            </select>
          </div>
          <div>
            <label className={labelStyle}>Duration</label>
            <select name="PlanPeriod" value={formData.PlanPeriod} onChange={handleInputChange} className={selectStyle} required>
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

          <div className="grid grid-cols-4 gap-4 col-span-1 md:col-span-2">
            <div>
              <label className={labelStyle}>Last Expiry Date</label>
              <input
                type="text"
                value={formData.LastExpiryDate && gymSettings ? format(parseISO(formData.LastExpiryDate), gymSettings.dateFormat) : ''}
                readOnly
                className={`${inputStyle} bg-zinc-50 dark:bg-zinc-900 cursor-not-allowed`}
              />
            </div>
            <div>
              <label className={labelStyle}>Renewal Date</label>
              <input type="date" name="DateOfRenewal" value={formData.DateOfRenewal} onChange={handleInputChange} className={inputStyle} required />
            </div>
            <div>
              <label className={labelStyle}>Admission Expiry</label>
              <input
                type="text"
                value={formData.MembershipExpiryDate && gymSettings ? format(parseISO(formData.MembershipExpiryDate), gymSettings.dateFormat) : ''}
                readOnly
                className={`${inputStyle} bg-zinc-50 dark:bg-zinc-900 cursor-not-allowed`}
              />
            </div>
            <div>
              <label className={labelStyle}>Receipt No.</label>
              <input type="number" name="RenewalReceiptNumber" value={formData.RenewalReceiptNumber || ''} onChange={handleInputChange} placeholder="Renewal Ref#" className={inputStyle} min="0" max="9999999999" onWheel={(e) => e.target.blur()} />
            </div>
          </div>

          {enablePersonalTraining && ptPlans.length > 0 && (
            <div className="col-span-1 md:col-span-2 grid grid-cols-2 md:grid-cols-3 gap-4 items-end">
              <div>
                <label className={labelStyle}>Personal Training</label>
                <select
                  value={formData.ptPlanType || ''}
                  onChange={(e) => setFormData(prev => ({ ...prev, ptPlanType: e.target.value }))}
                  className={selectStyle}
                >
                  <option value="">None</option>
                  {ptPlans.map(p => (<option key={p} value={p}>{p}</option>))}
                </select>
              </div>
            </div>
          )}

          <div className="col-span-1 md:col-span-2">
            <div className="bg-zinc-50 dark:bg-zinc-900 rounded-xl p-5 space-y-4 border border-zinc-200 dark:border-zinc-700">
              <h3 className="font-bold text-zinc-900 dark:text-white text-base">Bill Summary</h3>

              <div className="flex justify-between items-center">
                <span className="text-zinc-600 dark:text-zinc-400">Plan Price</span>
                <span className="font-medium text-zinc-900 dark:text-white">
                  ₹{formData.PlanType && formData.PlanPeriod && pricingMatrix[formData.PlanType]?.[formData.PlanPeriod]?.price
                    ? parseFloat(pricingMatrix[formData.PlanType][formData.PlanPeriod].price).toLocaleString()
                    : '0'}
                </span>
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
                    <input
                      type="number"
                      name="paidAmount"
                      value={formData.paidAmount === null ? '' : formData.paidAmount}
                      onChange={handleInputChange}
                      className={inputStyle}
                      min="0"
                      max="99999999"
                      onWheel={(e) => e.target.blur()} />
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
        templateType="Renewal"
        memberName={successModalData?.memberName}
        amount={successModalData?.amount}
      />
    </div>
  );
}
