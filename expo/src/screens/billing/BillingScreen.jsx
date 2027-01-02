import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  KeyboardAvoidingView,
  Platform,
  Switch,
  Image,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { format } from 'date-fns';
import { useTheme } from '../../context/ThemeContext';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { useSync } from '../../context/SyncContext';
import { api } from '../../services/api';
import { loadProductsCache, filterProducts, refreshAllProductsCache } from '../../services/catalogCache';
import { loadMembersCache, filterMembers } from '../../services/membersCache';
import { OUTBOX_STATUS, computePendingStockDeductions } from '../../services/outbox';
import {
  loadPricingContext,
  loadTermsFor,
  loadBranchPhoneCode,
  getPlanTypes,
  getPlanPeriods,
  getPlanPrice,
  planPriceError,
  getPtPlans,
  getPtPrice,
  computeNextDueDate,
  computeExpiryDate,
  buildMembershipInvoiceItems,
  roundMoney,
  getFormDiscount,
  applyFormDiscount,
  followPaid,
  paidOverTotalError,
  paidMissingError,
} from '../../services/pricing';
import {
  billSettings,
  settingsBlockText,
  SETTINGS_LOADING_TEXT,
  PRICES_FAILED_TEXT,
} from '../../services/gymSettings';
import { offlineSavedToast, replyGst } from '../../services/autoBillSend';
import SettingsNeeded from '../../components/SettingsNeeded';
import MoneySummary from '../../components/MoneySummary';
import Header from '../../components/Header';
import Input from '../../components/Input';
import PhotoPicker from '../../components/PhotoPicker';
import DateField from '../../components/DateField';
import SelectField from '../../components/SelectField';
import Button from '../../components/Button';
import Badge from '../../components/Badge';
import Modal from '../../components/Modal';
import MobileDrawer from '../../components/MobileDrawer';
import BillingSuccessModal from '../../components/BillingSuccessModal';
import PendingBalancesTab from './PendingBalancesTab';
import ReAdmissionTab from './ReAdmissionTab';
import useScrollToField from './useScrollToField';
import { colors } from '../../theme/colors';

const PAYMENT_MODES = ['CASH', 'UPI', 'CARD', 'BANK'];
const GENDER_OPTIONS = [
  { label: 'Male', value: 'M' },
  { label: 'Female', value: 'F' },
  { label: 'Other', value: 'O' },
];
const SUPPLEMENT_STATUS_OPTIONS = [
  { label: 'Paid', value: 'PAID' },
  { label: 'Partial', value: 'PARTIAL' },
  { label: 'Unpaid', value: 'UNPAID' },
];

const NAME_REGEX = /^[A-Za-z\s]{2,50}$/;
const PHONE_REGEX = /^[0-9]{10}$/;
const AADHAAR_REGEX = /^[0-9]{12}$/;

const createEmptyAdmissionForm = (admissionFee = 0, clientNumber = null) => ({
  Name: '',
  MembershipReceiptnumber: clientNumber,
  Gender: '',
  Age: '',
  height: '',
  weight: '',
  DateOfJoining: format(new Date(), 'yyyy-MM-dd'),
  DateOfReJoin: '',
  Billtype: 'Admission',
  Address: '',
  Whatsapp: '',
  PlanPeriod: '',
  PlanType: '',
  MembershipExpiryDate: '',
  LastPaymentDate: '',
  NextDuedate: '',
  LastPaymentAmount: '0',
  RenewalReceiptNumber: null,
  Aadhaar: '',
  Remark: '',
  Mobile: '',
  agreeTerms: true,
  admissionPrice: String(admissionFee || 0),
  extraAmount: '0',
  paymentMode: 'CASH',
  paidAmount: '0',
  ptPlanType: '',
  ptAmount: '0',
});

const createEmptyRenewalForm = () => ({
  PlanType: '',
  PlanPeriod: '',
  LastExpiryDate: '',
  DateOfRenewal: format(new Date(), 'yyyy-MM-dd'),
  MembershipExpiryDate: '',
  NextDuedate: '',
  extraAmount: '0',
  RenewalReceiptNumber: '',
  ptPlanType: '',
  ptAmount: '0',
  LastPaymentAmount: '0',
  paidAmount: '0',
  paymentMode: 'CASH',
  agreeTerms: false,
  Remark: '',
});

const createEmptySupplementForm = () => ({
  customerName: '',
  customerWhatsapp: '',
  paymentMode: 'CASH',
  paymentStatus: 'PAID',
  paidAmount: '',
  remarks: '',
});

const formatWeight = (w) => {
  if (!w) return '';
  return /^\d+(\.\d+)?$/.test(String(w)) ? `${w} kg` : String(w);
};

const getProductPrice = (p) =>
  Number(p?.SellingPrice) || parseFloat(p?.MRPPrice) || parseFloat(p?.LandingPrice) || 0;

const resolveRequestedTab = (requested, isStaff) => {
  if (!requested) return 'admission';
  if (requested === 'pending' && isStaff) return 'admission';
  return requested;
};

const normalizePhoneForSearch = (raw, code = '+91') => {
  const cleaned = String(raw || '').trim();
  if (!cleaned) return null;
  if (cleaned.startsWith('+')) return cleaned;
  const digits = cleaned.replace(/\D/g, '');
  if (!digits) return null;
  const rawPrefix = String(code || '+91').trim();
  const prefix = rawPrefix.startsWith('+')
    ? rawPrefix
    : `+${rawPrefix.replace(/\D/g, '') || '91'}`;
  return digits.length === 10 ? `${prefix}${digits}` : `+${digits}`;
};

const validatePaidAmount = (rawPaid, total) => {
  if (rawPaid === '' || rawPaid === null || rawPaid === undefined) return null;
  const num = parseFloat(rawPaid);
  if (Number.isNaN(num) || num < 0) return 'Paid amount cannot be negative';
  if (num > total) {
    return `Paid amount cannot exceed total (₹${(Number(total) || 0).toLocaleString('en-IN')})`;
  }
  return null;
};

export default function BillingScreen({ navigation, route }) {
  const { theme } = useTheme();
  const { currentUser, userRole, gymId, userId } = useAuth();
  const currentUserDisplayName =
    currentUser?.fullName || currentUser?.name || currentUser?.username || null;
  const { showToast } = useToast();
  const { items: outboxItems, lastSyncedAt, isOnline } = useSync();

  const isStaff = userRole === 'STAFF';
  const [activeTab, setActiveTab] = useState(() =>
    resolveRequestedTab(route?.params?.tab, isStaff)
  ); // 'admission' | 'readmission' | 'renewal' | 'pending' | 'supplement'
  const tabBarScrollRef = useRef(null);
  const tabLayoutsRef = useRef({});
  const scrollViewRef = useRef(null);
  const { registerField, scrollToFirstError } = useScrollToField(scrollViewRef);
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [supplementsForbidden, setSupplementsForbidden] = useState(false);
  const [successModalData, setSuccessModalData] = useState(null);

  // Shared pricing / settings / terms / branch state
  const [memberMatrix, setMemberMatrix] = useState({});
  const [ptMatrix, setPtMatrix] = useState({});
  // Null until the gym settings are known.
  const [gymSettings, setGymSettings] = useState(null);
  const [settingsFromCache, setSettingsFromCache] = useState(false);
  const feeLoadedRef = useRef(false);
  const feeTypedRef = useRef(false);
  const [pricingFromCache, setPricingFromCache] = useState(false);
  const [memberMatrixFailed, setMemberMatrixFailed] = useState(false);
  const [pricingLoaded, setPricingLoaded] = useState(false);
  const [countryCode, setCountryCode] = useState('+91');
  const [admissionTerms, setAdmissionTerms] = useState([]);
  const [renewalTerms, setRenewalTerms] = useState([]);
  const [proteinTerms, setProteinTerms] = useState([]);

  // New Admission State
  const [clientNumber, setClientNumber] = useState(null);
  const [admissionForm, setAdmissionForm] = useState(() => createEmptyAdmissionForm(0, null));
  const [admissionPhoto, setAdmissionPhoto] = useState(null);
  const [renewalPhoto, setRenewalPhoto] = useState(null);
  const [applyAdmissionFee, setApplyAdmissionFee] = useState(true);
  const [admissionErrors, setAdmissionErrors] = useState({});
  const [showDuplicateModal, setShowDuplicateModal] = useState(false);
  const [duplicates, setDuplicates] = useState([]);

  // Renewal State
  const [renewalSearch, setRenewalSearch] = useState('');
  const [searchedMembers, setSearchedMembers] = useState([]);
  const [selectedRenewalMember, setSelectedRenewalMember] = useState(null);
  const [renewalForm, setRenewalForm] = useState(createEmptyRenewalForm);
  const [renewalErrors, setRenewalErrors] = useState({});

  // Supplement POS State
  const [supplements, setSupplements] = useState([]);
  const [showingCache, setShowingCache] = useState(false);
  const [supplementSearch, setSupplementSearch] = useState('');
  const [cartItems, setCartItems] = useState([]);
  const [highlightedProduct, setHighlightedProduct] = useState(null);
  const [discount, setDiscount] = useState('0');
  const [additionalAmount, setAdditionalAmount] = useState('');
  const [supplementForm, setSupplementForm] = useState(createEmptySupplementForm);
  const [saleErrors, setSaleErrors] = useState({});

  const planTypes = useMemo(() => getPlanTypes(memberMatrix), [memberMatrix]);
  const ptPlans = useMemo(() => getPtPlans(ptMatrix), [ptMatrix]);
  const enablePersonalTraining = Boolean(gymSettings?.enablePersonalTraining);

  useEffect(() => {
    if (route?.params?.tab || route?.params?.action) {
      if (route?.params?.tab) {
        setActiveTab(resolveRequestedTab(route.params.tab, isStaff));
      }
      navigation?.setParams?.({ tab: undefined, action: undefined });
    }
  }, [route?.params?.tab, route?.params?.action, isStaff, navigation]);

  const scrollActiveTabIntoView = useCallback((tabId) => {
    const layout = tabLayoutsRef.current[tabId];
    if (layout && tabBarScrollRef.current?.scrollTo) {
      tabBarScrollRef.current.scrollTo({
        x: Math.max(0, layout.x - 16),
        animated: true,
      });
    }
  }, []);

  useEffect(() => {
    scrollActiveTabIntoView(activeTab);
    const t = setTimeout(() => scrollActiveTabIntoView(activeTab), 80);
    return () => clearTimeout(t);
  }, [activeTab, scrollActiveTabIntoView]);

  const fetchClientNumber = useCallback(async () => {
    try {
      const res = await api.get('/api/members/generate-client-number');
      if (res?.ok && res.data?.clientNumber != null) {
        const num = res.data.clientNumber;
        setClientNumber(num);
        setAdmissionForm((prev) => ({ ...prev, MembershipReceiptnumber: num }));
        return num;
      }
    } catch (_) {}
    setClientNumber(null);
    setAdmissionForm((prev) => ({ ...prev, MembershipReceiptnumber: null }));
    return null;
  }, []);

  const loadSharedBillingConfig = useCallback(async () => {
    // The terms and the phone code do not hold up the bill forms.
    const showTerms = (type, setTerms) =>
      loadTermsFor(type, { gymId })
        .then((terms) => setTerms(Array.isArray(terms) ? terms : []))
        .catch(() => {});
    showTerms('Admission', setAdmissionTerms);
    showTerms('Renewal', setRenewalTerms);
    showTerms('Protein', setProteinTerms);
    loadBranchPhoneCode({ gymId })
      .then((code) => setCountryCode(code || '+91'))
      .catch(() => {});

    try {
      const pricingCtx = await loadPricingContext({ gymId });

      setMemberMatrix(pricingCtx.memberMatrix || {});
      setPtMatrix(pricingCtx.ptMatrix || {});
      setPricingFromCache(Boolean(pricingCtx.fromCache));
      setMemberMatrixFailed(Boolean(pricingCtx.memberMatrixFailed));

      const s = billSettings(pricingCtx.settings);
      setGymSettings(s);
      setSettingsFromCache(Boolean(pricingCtx.settingsFromCache));

      if (s) {
        const firstLoad = !feeLoadedRef.current && !feeTypedRef.current;
        feeLoadedRef.current = true;
        setAdmissionForm((prev) => ({
          ...prev,
          admissionPrice:
            firstLoad || (!prev.Name && prev.admissionPrice === '0')
              ? String(s.admissionFee)
              : prev.admissionPrice,
        }));
      }
    } catch (_) {}
    // A failed load must not block the forms.
    setPricingLoaded(true);
  }, [gymId]);

  const fetchSupplements = useCallback(async () => {
    try {
      const res = await api.get('/api/proteins/?page=1&page_size=200');
      if (res.status === 403) {
        setSupplementsForbidden(true);
        return;
      }
      if (res.ok && res.data) {
        setSupplementsForbidden(false);
        const list = Array.isArray(res.data) ? res.data : res.data.data || [];
        setSupplements(list);
        setShowingCache(false);
        refreshAllProductsCache(gymId).catch(() => {});
      } else {
        const cached = await loadProductsCache(gymId);
        if (cached) {
          setSupplements(filterProducts(cached.list, ''));
          setShowingCache(true);
        }
      }
    } catch (_) {}
  }, [gymId]);

  useEffect(() => {
    loadSharedBillingConfig();
    fetchClientNumber();
    fetchSupplements();
  }, [loadSharedBillingConfig, fetchClientNumber, fetchSupplements]);

  useEffect(() => {
    if (!navigation?.addListener) return;
    const unsubscribe = navigation.addListener('focus', () => {
      loadSharedBillingConfig();
      fetchSupplements();
    });
    return unsubscribe;
  }, [navigation, loadSharedBillingConfig, fetchSupplements]);

  useEffect(() => {
    if (lastSyncedAt && isOnline) {
      fetchSupplements();
      loadSharedBillingConfig();
      fetchClientNumber();
    }
  }, [lastSyncedAt, isOnline, fetchSupplements, loadSharedBillingConfig, fetchClientNumber]);

  // ── Admission Auto-Calculations ──────────────────────────────────────────────
  const admissionBasePrice = useMemo(
    () => getPlanPrice(memberMatrix, admissionForm.PlanType, admissionForm.PlanPeriod),
    [memberMatrix, admissionForm.PlanType, admissionForm.PlanPeriod]
  );

  useEffect(() => {
    if (admissionForm.PlanPeriod === 'Daily') {
      setApplyAdmissionFee(false);
    } else if (admissionForm.PlanPeriod && admissionForm.PlanPeriod !== 'Daily') {
      setApplyAdmissionFee(true);
    }
  }, [admissionForm.PlanPeriod]);

  useEffect(() => {
    const ptAmt = getPtPrice(ptMatrix, admissionForm.ptPlanType, admissionForm.PlanPeriod);
    setAdmissionForm((prev) => ({ ...prev, ptAmount: String(ptAmt) }));
  }, [admissionForm.ptPlanType, admissionForm.PlanPeriod, ptMatrix]);

  useEffect(() => {
    const admFee = applyAdmissionFee ? parseFloat(admissionForm.admissionPrice) || 0 : 0;
    const ptAmt = admissionForm.ptPlanType ? parseFloat(admissionForm.ptAmount) || 0 : 0;
    const total = admissionBasePrice + admFee + ptAmt;
    setAdmissionForm((prev) => ({
      ...prev,
      LastPaymentAmount: String(total),
      paidAmount: followPaid(prev, total),
      discountInput: null,
    }));
  }, [
    admissionBasePrice,
    admissionForm.admissionPrice,
    admissionForm.ptPlanType,
    admissionForm.ptAmount,
    applyAdmissionFee,
  ]);

  useEffect(() => {
    if (!admissionForm.PlanPeriod || !admissionForm.DateOfJoining) {
      setAdmissionForm((prev) => ({
        ...prev,
        NextDuedate: '',
        MembershipExpiryDate: '',
      }));
      return;
    }
    const nextDue = computeNextDueDate(
      admissionForm.DateOfJoining,
      admissionForm.PlanPeriod,
      0
    );
    const expiry = computeExpiryDate(
      admissionForm.DateOfJoining,
      admissionForm.PlanPeriod,
      0,
      gymSettings?.admissionExpiryDays
    );
    setAdmissionForm((prev) => ({
      ...prev,
      NextDuedate: nextDue,
      MembershipExpiryDate: expiry,
    }));
  }, [
    admissionForm.PlanPeriod,
    admissionForm.DateOfJoining,
    gymSettings?.admissionExpiryDays,
  ]);

  // ── Renewal Auto-Calculations ────────────────────────────────────────────────
  const renewalBasePrice = useMemo(
    () => getPlanPrice(memberMatrix, renewalForm.PlanType, renewalForm.PlanPeriod),
    [memberMatrix, renewalForm.PlanType, renewalForm.PlanPeriod]
  );

  useEffect(() => {
    const ptAmt = getPtPrice(ptMatrix, renewalForm.ptPlanType, renewalForm.PlanPeriod);
    setRenewalForm((prev) => ({ ...prev, ptAmount: String(ptAmt) }));
  }, [renewalForm.ptPlanType, renewalForm.PlanPeriod, ptMatrix]);

  useEffect(() => {
    const ptAmt = renewalForm.ptPlanType ? parseFloat(renewalForm.ptAmount) || 0 : 0;
    const total = renewalBasePrice + ptAmt;
    setRenewalForm((prev) => ({
      ...prev,
      LastPaymentAmount: String(total),
      paidAmount: followPaid(prev, total),
      discountInput: null,
    }));
  }, [renewalBasePrice, renewalForm.ptPlanType, renewalForm.ptAmount]);

  useEffect(() => {
    if (!renewalForm.PlanPeriod || !renewalForm.DateOfRenewal) {
      setRenewalForm((prev) => ({
        ...prev,
        NextDuedate: '',
        MembershipExpiryDate: '',
      }));
      return;
    }
    const nextDue = computeNextDueDate(
      renewalForm.DateOfRenewal,
      renewalForm.PlanPeriod,
      0
    );
    const expiry = computeExpiryDate(
      renewalForm.DateOfRenewal,
      renewalForm.PlanPeriod,
      0,
      gymSettings?.admissionExpiryDays
    );
    setRenewalForm((prev) => ({
      ...prev,
      NextDuedate: nextDue,
      MembershipExpiryDate: expiry,
    }));
  }, [
    renewalForm.PlanPeriod,
    renewalForm.DateOfRenewal,
    gymSettings?.admissionExpiryDays,
  ]);

  // A Daily plan has no admission expiry date.
  const billBlockText = (period) =>
    settingsBlockText(
      gymSettings,
      settingsFromCache,
      period === 'Daily' ? [] : ['admissionExpiryDays']
    );

  // ── Supplement POS Calculations ──────────────────────────────────────────────
  const pendingStockDeductions = useMemo(
    () => computePendingStockDeductions(outboxItems),
    [outboxItems]
  );

  const pendingSupplementSales = useMemo(
    () =>
      (outboxItems || []).filter(
        (item) => item.entity_type === 'supplement_invoice' && item.status !== OUTBOX_STATUS.DONE
      ),
    [outboxItems]
  );

  const queuedRenewals = useMemo(
    () =>
      (outboxItems || []).filter(
        (item) => item.entity_type === 'member_renewal' && item.status !== OUTBOX_STATUS.DONE
      ),
    [outboxItems]
  );

  const queuedAdmissions = useMemo(
    () =>
      (outboxItems || []).filter(
        (item) => item.entity_type === 'member' && item.status !== OUTBOX_STATUS.DONE
      ),
    [outboxItems]
  );

  const filteredSupplements = useMemo(() => {
    const q = supplementSearch.trim().toLowerCase();
    if (!q) return supplements;
    return supplements.filter(
      (p) =>
        (p.ProductName || '').toLowerCase().includes(q) ||
        (p.Brand || '').toLowerCase().includes(q) ||
        (p.Flavour || '').toLowerCase().includes(q) ||
        (p.Weight || '').toLowerCase().includes(q)
    );
  }, [supplements, supplementSearch]);

  const supplementSubtotal = useMemo(
    () => cartItems.reduce((sum, item) => sum + item.price * item.quantity, 0),
    [cartItems]
  );
  const supplementTotalItems = useMemo(
    () => cartItems.reduce((sum, item) => sum + item.quantity, 0),
    [cartItems]
  );
  const supplementDiscountNum = parseFloat(discount) || 0;
  const additionalInput = parseFloat(additionalAmount) || 0;
  const additionalNum = roundMoney(Math.max(0, additionalInput));
  const supplementTotal = Math.max(
    0,
    roundMoney(supplementSubtotal + additionalNum - supplementDiscountNum)
  );

  useEffect(() => {
    if (supplementForm.paymentStatus === 'PAID') {
      setSupplementForm((prev) => ({ ...prev, paidAmount: String(supplementTotal) }));
    } else if (supplementForm.paymentStatus === 'UNPAID') {
      setSupplementForm((prev) => ({ ...prev, paidAmount: '0' }));
    }
  }, [supplementForm.paymentStatus, supplementTotal]);

  const supplementPaidNum = parseFloat(supplementForm.paidAmount) || 0;
  const supplementPendingBalance = supplementTotal - supplementPaidNum;

  const getQueuedBadgeProps = (status) => {
    if (status === OUTBOX_STATUS.CONFLICT) return { label: 'Conflict', type: 'danger' };
    if (status === OUTBOX_STATUS.FAILED) return { label: 'Sync failed', type: 'danger' };
    if (status === OUTBOX_STATUS.NEEDS_REVIEW) return { label: 'Needs Review', type: 'warning' };
    return { label: 'Pending sync', type: 'warning' };
  };

  // ── Admission Handlers ───────────────────────────────────────────────────────
  const clearAdmissionError = (field) =>
    setAdmissionErrors((e) => (e[field] ? { ...e, [field]: undefined } : e));

  const validateAdmission = () => {
    const errs = {};
    const name = admissionForm.Name.trim();
    if (!name) errs.Name = 'Full Name is required';
    else if (!NAME_REGEX.test(name)) errs.Name = 'Name must be 2–50 letters only';

    if (!admissionForm.Gender) errs.Gender = 'Gender is required';

    const ageNum = parseInt(admissionForm.Age, 10);
    if (!admissionForm.Age || isNaN(ageNum) || ageNum < 1 || ageNum > 120) {
      errs.Age = 'Valid age (1–120) is required';
    }

    if (admissionForm.height) {
      const h = parseFloat(admissionForm.height);
      if (isNaN(h) || h < 1 || h > 10) errs.height = 'Height must be 1–10 ft';
    }
    if (admissionForm.weight) {
      const w = parseInt(admissionForm.weight, 10);
      if (isNaN(w) || w < 1 || w > 500) errs.weight = 'Weight must be 1–500 kg';
    }

    const mobile = admissionForm.Mobile.trim();
    if (!PHONE_REGEX.test(mobile)) errs.Mobile = 'Mobile number must be exactly 10 digits';

    const whatsapp = admissionForm.Whatsapp.trim();
    if (whatsapp && !PHONE_REGEX.test(whatsapp)) {
      errs.Whatsapp = 'WhatsApp number must be exactly 10 digits';
    }

    const aadhaar = admissionForm.Aadhaar.trim();
    if (aadhaar && !AADHAAR_REGEX.test(aadhaar)) {
      errs.Aadhaar = 'Aadhaar must be exactly 12 digits';
    }

    if (!admissionForm.PlanType) errs.PlanType = 'Gym Plan is required';
    if (!admissionForm.PlanPeriod) errs.PlanPeriod = 'Duration is required';
    if (!admissionForm.DateOfJoining) errs.DateOfJoining = 'Join Date is required';
    const paidErr = validatePaidAmount(
      admissionForm.paidAmount,
      parseFloat(admissionForm.LastPaymentAmount) || 0
    );
    if (paidErr) errs.paidAmount = paidErr;
    // The field shows this error while Paid is empty. It is not kept in the field state.
    const paidMissing = paidMissingError(admissionForm.paidAmount, admissionForm.LastPaymentAmount);
    if (paidMissing) errs.paidMissing = paidMissing;
    if (!admissionForm.agreeTerms) errs.agreeTerms = 'Please agree to the terms and conditions';

    setAdmissionErrors(errs);
    if (Object.keys(errs).length > 0) {
      scrollToFirstError(errs, (_key, message) => {
        showToast(message, 'error');
      });
      return false;
    }
    return true;
  };

  const resetAdmissionForm = useCallback(() => {
    setApplyAdmissionFee(true);
    setAdmissionPhoto(null);
    setAdmissionForm(createEmptyAdmissionForm(gymSettings?.admissionFee, null));
    setAdmissionErrors({});
    fetchClientNumber();
  }, [gymSettings?.admissionFee, fetchClientNumber]);

  const resetRenewalForm = useCallback(() => {
    setSelectedRenewalMember(null);
    setRenewalPhoto(null);
    setRenewalSearch('');
    setSearchedMembers([]);
    setRenewalForm(createEmptyRenewalForm());
    setRenewalErrors({});
  }, []);

  const resetSupplementForm = useCallback(() => {
    setCartItems([]);
    setHighlightedProduct(null);
    setDiscount('0');
    setAdditionalAmount('');
    setSupplementSearch('');
    setSupplementForm(createEmptySupplementForm());
    setSaleErrors({});
  }, []);

  const handleCloseSuccessModal = useCallback(() => {
    const modalType = successModalData?.type;
    setSuccessModalData(null);
    if (modalType === 'admission') resetAdmissionForm();
    else if (modalType === 'renewal') resetRenewalForm();
    else if (modalType === 'supplement') resetSupplementForm();
  }, [successModalData?.type, resetAdmissionForm, resetRenewalForm, resetSupplementForm]);

  const submitAdmission = async () => {
    setSubmitting(true);
    try {
      const nameTrimmed = admissionForm.Name.trim();
      const mobileTrimmed = admissionForm.Mobile.trim();
      const whatsappTrimmed = admissionForm.Whatsapp.trim();
      const aadhaarTrimmed = admissionForm.Aadhaar.trim();
      const totalNum = parseFloat(admissionForm.LastPaymentAmount) || 0;
      const paidNum = parseFloat(admissionForm.paidAmount) || 0;
      const ageNum = parseInt(admissionForm.Age, 10);
      const heightNum = admissionForm.height ? parseFloat(admissionForm.height) : null;
      const weightNum = admissionForm.weight ? parseInt(admissionForm.weight, 10) : null;

      const hasMatrixPrice = Boolean(
        admissionForm.PlanType &&
          admissionForm.PlanPeriod &&
          memberMatrix?.[admissionForm.PlanType]?.[admissionForm.PlanPeriod]
      );
      const payload = {
        Name: nameTrimmed,
        MembershipReceiptnumber: isOnline ? (clientNumber ?? null) : null,
        Gender: admissionForm.Gender,
        Age: ageNum,
        height: heightNum,
        weight: weightNum,
        DateOfJoining: admissionForm.DateOfJoining,
        DateOfReJoin: '',
        Billtype: 'Admission',
        Address: admissionForm.Address.trim(),
        Whatsapp: whatsappTrimmed || null,
        PlanPeriod: admissionForm.PlanPeriod,
        PlanType: admissionForm.PlanType,
        MembershipExpiryDate: admissionForm.MembershipExpiryDate,
        LastPaymentDate: admissionForm.DateOfJoining,
        NextDuedate: admissionForm.NextDuedate,
        LastPaymentAmount: totalNum,
        RenewalReceiptNumber: null,
        Aadhaar: aadhaarTrimmed || null,
        Remark: admissionForm.Remark.trim() || null,
        Mobile: mobileTrimmed,
        agreeTerms: !!admissionForm.agreeTerms,
        admissionPrice: applyAdmissionFee ? parseFloat(admissionForm.admissionPrice) || 0 : 0,
        extraAmount: 0,
        paymentMode: admissionForm.paymentMode || 'CASH',
        paidAmount: paidNum,
        ptPlanType: admissionForm.ptPlanType || null,
        ptPlanPeriod: admissionForm.ptPlanType ? admissionForm.PlanPeriod : null,
        ptAmount: admissionForm.ptPlanType ? parseFloat(admissionForm.ptAmount) || 0 : 0,
        ...(hasMatrixPrice ? { planListPrice: admissionBasePrice } : {}),
      };

      const res = await api.postWithPhoto('/api/members', payload, admissionPhoto, {
        label: `Admission – ${nameTrimmed}`,
        entityType: 'member',
        memberName: nameTrimmed,
      });

      if (res.ok) {
        if (res.queued) {
          if (res.photoError) {
            showToast(
              'Bill saved, but the photo was not uploaded. Add it on the member page.',
              'error'
            );
          } else {
            showToast(...(await offlineSavedToast(gymId, totalNum)), 6000);
          }
          setApplyAdmissionFee(true);
          setAdmissionPhoto(null);
          setAdmissionForm(createEmptyAdmissionForm(gymSettings?.admissionFee, null));
          setAdmissionErrors({});
        } else {
          if (res.photoQueued) {
            showToast('Photo will upload when online.', 'info');
          } else if (res.photoError) {
            showToast(
              'Bill saved, but the photo was not uploaded. Add it on the member page.',
              'error'
            );
          }
          const admFee = applyAdmissionFee ? parseFloat(admissionForm.admissionPrice) || 0 : 0;
          const ptAmt = admissionForm.ptPlanType ? parseFloat(admissionForm.ptAmount) || 0 : 0;
          const { items, subTotal, discount: invoiceDiscount } = buildMembershipInvoiceItems({
            planType: admissionForm.PlanType,
            planPeriod: admissionForm.PlanPeriod,
            planListPrice: hasMatrixPrice ? admissionBasePrice : 0,
            admissionFee: admFee,
            isReAdmission: false,
            extraAmount: 0,
            ptPlanType: admissionForm.ptPlanType,
            ptPlanPeriod: admissionForm.ptPlanType ? admissionForm.PlanPeriod : '',
            ptAmount: ptAmt,
            total: totalNum,
          });
          if (items.length === 0 && totalNum > 0) {
            items.push({
              description: admissionForm.PlanPeriod
                ? `${admissionForm.PlanType || 'Membership'} - ${admissionForm.PlanPeriod}`
                : admissionForm.PlanType || 'Membership Fees',
              quantity: 1,
              rate: totalNum,
              amount: totalNum,
            });
          }
          const status = paidNum >= totalNum ? 'PAID' : paidNum > 0 ? 'PARTIAL' : 'PENDING';
          const resolvedClientNo =
            res.data?.MembershipReceiptnumber ?? payload.MembershipReceiptnumber ?? null;
          setSuccessModalData({
            type: 'admission',
            invoicePayload: {
              memberId: res.data?.id || null,
              invoiceId: res.data?.invoiceId || res.data?.latestInvoiceId || res.data?.invoice?.id || null,
              createdBy:
                res.data?.latestInvoiceCreatedBy ||
                res.data?.createdBy ||
                res.data?.invoice?.createdBy ||
                currentUserDisplayName,
              createdInvoiceId: res.data?.createdInvoiceId,
              ...replyGst(res.data),
              customerName: nameTrimmed,
              customerWhatsapp: whatsappTrimmed || res.data?.Whatsapp || null,
              customerPhone: mobileTrimmed || res.data?.Mobile || null,
              customerAddress: admissionForm.Address.trim() || null,
              gender: admissionForm.Gender,
              age: ageNum,
              Aadhaar: res.data?.Aadhaar || aadhaarTrimmed || null,
              clientNumber: resolvedClientNo,
              receiptNumber: resolvedClientNo ?? '',
              invoiceDate: admissionForm.DateOfJoining,
              subTotal,
              tax: 0,
              discount: invoiceDiscount,
              total: totalNum,
              paidAmount: paidNum,
              balance: Math.max(0, totalNum - paidNum),
              billType: 'Admission',
              planType: admissionForm.PlanType,
              planPeriod: admissionForm.PlanPeriod,
              dateOfJoining: admissionForm.DateOfJoining,
              expiryDate:
                admissionForm.MembershipExpiryDate || res.data?.admission_expiry_date || '',
              nextDueDate: admissionForm.NextDuedate,
              ptPlanType: admissionForm.ptPlanType || null,
              ptPlanPeriod: admissionForm.ptPlanType ? admissionForm.PlanPeriod : null,
              hasImage: Boolean(admissionPhoto || res.data?.hasImage),
              localPhotoUri: admissionPhoto?.uri || null,
              paymentMode: admissionForm.paymentMode || 'CASH',
              status,
              items,
            },
            member: res.data || null,
            invoiceId: res.data?.invoiceId || res.data?.latestInvoiceId || res.data?.invoice?.id || null,
            termsPoints: admissionTerms,
            phone:
              whatsappTrimmed || mobileTrimmed || res.data?.Whatsapp || res.data?.Mobile || '',
            templateType: 'Admission',
            memberName: nameTrimmed,
            amount: totalNum,
          });
        }
      } else {
        showToast(
          api.extractErrorMessage(res.data, res.error || 'Failed to create admission'),
          'error'
        );
      }
    } catch (_) {
      showToast('Network error while creating admission', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitAdmission = async () => {
    const blockText = pricingLoaded
      ? billBlockText(admissionForm.PlanPeriod)
      : SETTINGS_LOADING_TEXT;
    if (blockText) {
      showToast(blockText, 'error');
      return;
    }
    if (!validateAdmission()) return;

    setSubmitting(true);
    try {
      const nameTrimmed = admissionForm.Name.trim();
      const mobileTrimmed = admissionForm.Mobile.trim();
      const whatsappTrimmed = admissionForm.Whatsapp.trim();
      const aadhaarTrimmed = admissionForm.Aadhaar.trim();
      const normalizedMobile = normalizePhoneForSearch(mobileTrimmed, countryCode);
      const normalizedWhatsapp = whatsappTrimmed
        ? normalizePhoneForSearch(whatsappTrimmed, countryCode)
        : null;

      let dupMatches = [];
      if (isOnline) {
        const dupRes = await api.post(
          '/api/members/search-duplicates',
          {
            Name: nameTrimmed,
            Mobile: normalizedMobile || mobileTrimmed,
            Whatsapp: normalizedWhatsapp || whatsappTrimmed || null,
            Aadhaar: aadhaarTrimmed || null,
          },
          { skipOfflineQueue: true }
        );
        if (dupRes.ok && Array.isArray(dupRes.data)) {
          dupMatches = dupRes.data;
        } else if (dupRes.status === 0) {
          dupMatches = await checkOfflineDuplicates(
            nameTrimmed,
            normalizedMobile || mobileTrimmed,
            normalizedWhatsapp || whatsappTrimmed,
            mobileTrimmed,
            whatsappTrimmed
          );
        }
      } else {
        dupMatches = await checkOfflineDuplicates(
          nameTrimmed,
          normalizedMobile || mobileTrimmed,
          normalizedWhatsapp || whatsappTrimmed,
          mobileTrimmed,
          whatsappTrimmed
        );
      }

      if (dupMatches.length > 0) {
        setDuplicates(dupMatches);
        setShowDuplicateModal(true);
        setSubmitting(false);
        return;
      }
    } catch (_) {}

    await submitAdmission();
  };

  const checkOfflineDuplicates = async (...terms) => {
    const cached = await loadMembersCache({ gymId, userId });
    const list = cached?.list || [];
    if (list.length === 0) return [];
    const seen = new Set();
    const matches = [];
    for (const term of terms) {
      if (!term) continue;
      for (const m of filterMembers(list, term)) {
        if (m?.id && !seen.has(m.id)) {
          seen.add(m.id);
          matches.push(m);
        }
      }
    }
    return matches;
  };

  // ── Renewal Handlers ─────────────────────────────────────────────────────────
  const handleSearchRenewal = async (term) => {
    setRenewalSearch(term);
    const trimmed = (term || '').trim();
    const isNumeric = /^\d+$/.test(trimmed);
    if (!trimmed || (!isNumeric && trimmed.length < 2)) {
      setSearchedMembers([]);
      return;
    }
    const query = isNumeric ? String(parseInt(trimmed, 10)) : trimmed;
    try {
      const res = await api.get(`/api/members/?page=1&page_size=10&search=${encodeURIComponent(query)}`);
      if (res.ok && res.data) {
        const list = Array.isArray(res.data) ? res.data : res.data.data || [];
        setSearchedMembers(list);
      } else if (res.status === 0) {
        const cached = await loadMembersCache({ gymId, userId });
        setSearchedMembers(cached ? filterMembers(cached.list, query).slice(0, 10) : []);
      }
    } catch (_) {}
  };

  const handleSelectRenewalMember = (member) => {
    const lastExp = member.NextDuedate ? String(member.NextDuedate).split('T')[0] : '';
    setSelectedRenewalMember(member);
    setRenewalPhoto(null);
    setRenewalErrors({});
    setRenewalForm({
      ...createEmptyRenewalForm(),
      PlanType: member.PlanType || '',
      PlanPeriod: member.PlanPeriod || '',
      LastExpiryDate: lastExp,
      DateOfRenewal: format(new Date(), 'yyyy-MM-dd'),
    });
  };

  const handleSubmitRenewal = async () => {
    if (!selectedRenewalMember) {
      showToast('Please select a member first', 'error');
      return;
    }
    // Without the prices, the plan check gives a wrong message.
    if (!pricingLoaded) {
      showToast('Plan prices are not loaded yet. Try again in a moment.', 'error');
      return;
    }
    const blockText = billBlockText(renewalForm.PlanPeriod);
    if (blockText) {
      showToast(blockText, 'error');
      return;
    }
    const errs = {};
    // Validate empty plan list even before the user selects a plan or duration.
    const priceErr =
      (renewalForm.PlanType && renewalForm.PlanPeriod) || getPlanTypes(memberMatrix).length === 0
        ? planPriceError(memberMatrix, renewalForm.PlanType, renewalForm.PlanPeriod, memberMatrixFailed)
        : null;
    if (priceErr) {
      errs[priceErr.field] = priceErr.message;
    } else {
      if (!renewalForm.PlanType) errs.PlanType = 'Plan is required';
      if (!renewalForm.PlanPeriod) errs.PlanPeriod = 'Duration is required';
    }
    if (!renewalForm.DateOfRenewal) errs.DateOfRenewal = 'Renewal Date is required';
    const paidErr = validatePaidAmount(
      renewalForm.paidAmount,
      parseFloat(renewalForm.LastPaymentAmount) || 0
    );
    if (paidErr) errs.paidAmount = paidErr;
    const paidMissing = paidMissingError(renewalForm.paidAmount, renewalForm.LastPaymentAmount);
    if (paidMissing) errs.paidMissing = paidMissing;
    if (!renewalForm.agreeTerms) errs.agreeTerms = 'Please agree to the terms and conditions';
    setRenewalErrors(errs);
    if (Object.keys(errs).length > 0) {
      scrollToFirstError(errs, (_key, message) => {
        showToast(message, 'error');
      });
      return;
    }

    const totalNum = parseFloat(renewalForm.LastPaymentAmount) || 0;
    const paidNum = parseFloat(renewalForm.paidAmount) || 0;
    const renewalReceiptNum = renewalForm.RenewalReceiptNumber
      ? parseInt(renewalForm.RenewalReceiptNumber, 10)
      : null;

    setSubmitting(true);
    try {
      const renewalName = selectedRenewalMember.Name;
      const hasMatrixPrice = Boolean(
        renewalForm.PlanType &&
          renewalForm.PlanPeriod &&
          memberMatrix?.[renewalForm.PlanType]?.[renewalForm.PlanPeriod]
      );
      const payload = {
        Name: renewalName,
        MembershipReceiptnumber: selectedRenewalMember.MembershipReceiptnumber,
        Gender: selectedRenewalMember.Gender || null,
        Age: selectedRenewalMember.Age ?? null,
        Mobile: selectedRenewalMember.Mobile || null,
        Whatsapp: selectedRenewalMember.Whatsapp || null,
        PlanType: renewalForm.PlanType,
        PlanPeriod: renewalForm.PlanPeriod,
        Billtype: 'Renewal',
        DateOfRenewal: renewalForm.DateOfRenewal,
        DateOfReJoin: renewalForm.DateOfRenewal,
        LastPaymentDate: renewalForm.DateOfRenewal,
        NextDuedate: renewalForm.NextDuedate || null,
        MembershipExpiryDate: renewalForm.MembershipExpiryDate || null,
        LastPaymentAmount: totalNum,
        paidAmount: paidNum,
        paymentMode: renewalForm.paymentMode || 'CASH',
        extraAmount: 0,
        RenewalReceiptNumber: !isNaN(renewalReceiptNum) ? renewalReceiptNum : null,
        ptPlanType: renewalForm.ptPlanType || null,
        ptPlanPeriod: renewalForm.ptPlanType ? renewalForm.PlanPeriod : null,
        ptAmount: renewalForm.ptPlanType ? parseFloat(renewalForm.ptAmount) || 0 : 0,
        ...(hasMatrixPrice ? { planListPrice: renewalBasePrice } : {}),
        agreeTerms: !!renewalForm.agreeTerms,
        termsAndConditions: renewalTerms,
        Remark: renewalForm.Remark?.trim() || null,
      };

      const res = await api.postWithPhoto('/api/members/renewal', payload, renewalPhoto, {
        label: `Renewal – ${renewalName}`,
        entityType: 'member_renewal',
        memberName: renewalName,
      });

      if (res.ok) {
        if (res.queued) {
          if (res.photoError) {
            showToast(
              'Bill saved, but the photo was not uploaded. Add it on the member page.',
              'error'
            );
          } else {
            showToast(...(await offlineSavedToast(gymId, totalNum)), 6000);
          }
          resetRenewalForm();
        } else {
          if (res.photoQueued) {
            showToast('Photo will upload when online.', 'info');
          } else if (res.photoError) {
            showToast(
              'Bill saved, but the photo was not uploaded. Add it on the member page.',
              'error'
            );
          }
          const ptAmt = renewalForm.ptPlanType ? parseFloat(renewalForm.ptAmount) || 0 : 0;
          const { items, subTotal, discount: invoiceDiscount } = buildMembershipInvoiceItems({
            planType: renewalForm.PlanType,
            planPeriod: renewalForm.PlanPeriod,
            planListPrice: hasMatrixPrice ? renewalBasePrice : 0,
            admissionFee: 0,
            isReAdmission: false,
            extraAmount: 0,
            ptPlanType: renewalForm.ptPlanType,
            ptPlanPeriod: renewalForm.ptPlanType ? renewalForm.PlanPeriod : '',
            ptAmount: ptAmt,
            total: totalNum,
          });
          if (items.length === 0 && totalNum > 0) {
            items.push({
              description: renewalForm.PlanPeriod
                ? `${renewalForm.PlanType || 'Renewal'} - ${renewalForm.PlanPeriod}`
                : renewalForm.PlanType || 'Renewal Fees',
              quantity: 1,
              rate: totalNum,
              amount: totalNum,
            });
          }
          const status = paidNum >= totalNum ? 'PAID' : paidNum > 0 ? 'PARTIAL' : 'PENDING';
          const mergedMember = { ...selectedRenewalMember, ...(res.data || {}) };
          const resolvedClientNo = mergedMember.MembershipReceiptnumber ?? null;
          setSuccessModalData({
            type: 'renewal',
            invoicePayload: {
              memberId: mergedMember.id || null,
              invoiceId: res.data?.invoiceId || res.data?.latestInvoiceId || res.data?.invoice?.id || null,
              createdBy:
                res.data?.latestInvoiceCreatedBy ||
                res.data?.createdBy ||
                res.data?.invoice?.createdBy ||
                currentUserDisplayName,
              createdInvoiceId: res.data?.createdInvoiceId,
              ...replyGst(res.data),
              customerName: renewalName,
              customerWhatsapp: mergedMember.Whatsapp || null,
              customerPhone: mergedMember.Mobile || null,
              customerAddress: mergedMember.Address || null,
              gender: mergedMember.Gender || null,
              age: mergedMember.Age ?? null,
              Aadhaar: mergedMember.Aadhaar || null,
              clientNumber: resolvedClientNo,
              receiptNumber: renewalReceiptNum ?? resolvedClientNo ?? '',
              invoiceDate: renewalForm.DateOfRenewal,
              subTotal,
              tax: 0,
              discount: invoiceDiscount,
              total: totalNum,
              paidAmount: paidNum,
              balance: Math.max(0, totalNum - paidNum),
              billType: 'Renewal',
              planType: renewalForm.PlanType,
              planPeriod: renewalForm.PlanPeriod,
              dateOfJoining: mergedMember.DateOfJoining || renewalForm.DateOfRenewal,
              dateOfRenewal: renewalForm.DateOfRenewal,
              expiryDate:
                renewalForm.MembershipExpiryDate || mergedMember.admission_expiry_date || '',
              nextDueDate: renewalForm.NextDuedate,
              renewalReceiptNumber:
                renewalReceiptNum ?? mergedMember.RenewalReceiptNumber ?? null,
              ptPlanType: renewalForm.ptPlanType || null,
              ptPlanPeriod: renewalForm.ptPlanType ? renewalForm.PlanPeriod : null,
              hasImage: Boolean(renewalPhoto || mergedMember.hasImage),
              localPhotoUri: renewalPhoto?.uri || null,
              paymentMode: renewalForm.paymentMode || 'CASH',
              status,
              items,
            },
            member: mergedMember,
            invoiceId: res.data?.invoiceId || res.data?.latestInvoiceId || res.data?.invoice?.id || null,
            termsPoints: renewalTerms,
            phone: mergedMember.Whatsapp || mergedMember.Mobile || '',
            templateType: 'Renewal',
            memberName: renewalName,
            amount: totalNum,
          });
        }
      } else {
        showToast(
          api.extractErrorMessage(res.data, res.error || 'Failed to renew membership'),
          'error'
        );
      }
    } catch (_) {
      showToast('Error submitting renewal', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  // ── Supplement POS Handlers ──────────────────────────────────────────────────
  const getAvailableStock = (product) => {
    const pendingSold = pendingStockDeductions[product.id] || 0;
    return Math.max(0, (product.Quantity || 0) - pendingSold);
  };

  const addCartItem = (protein) => {
    const availableStock = getAvailableStock(protein);
    const existing = cartItems.find((i) => i.id === protein.id);
    const nextQty = (existing ? existing.quantity : 0) + 1;
    if (nextQty > availableStock) {
      showToast(`Only ${availableStock} in stock for ${protein.ProductName}`, 'error');
      return;
    }

    if (existing) {
      setCartItems((prev) =>
        prev.map((i) => (i.id === protein.id ? { ...i, quantity: i.quantity + 1 } : i))
      );
    } else {
      setCartItems((prev) => [
        ...prev,
        {
          id: protein.id,
          productName: protein.ProductName || '',
          brand: protein.Brand || '',
          flavour: protein.Flavour || '',
          weight: protein.Weight || '',
          mrp: parseFloat(protein.MRPPrice) || 0,
          price: getProductPrice(protein),
          quantity: 1,
        },
      ]);
    }
    setSaleErrors((e) => (e.product ? { ...e, product: undefined } : e));
  };

  const removeCartItem = (id) => {
    setCartItems((prev) => prev.filter((i) => i.id !== id));
    if (highlightedProduct?.id === id) {
      setHighlightedProduct(null);
    }
  };

  const updateCartQuantity = (id, qty) => {
    if (qty < 1) {
      removeCartItem(id);
      return;
    }
    const product = supplements.find((p) => p.id === id);
    if (product) {
      const available = getAvailableStock(product);
      if (qty > available) {
        showToast(`Only ${available} in stock for ${product.ProductName}`, 'error');
        return;
      }
    }
    setCartItems((prev) => prev.map((i) => (i.id === id ? { ...i, quantity: qty } : i)));
  };

  const handleSubmitSupplementSale = async () => {
    // The bill PDF needs the settings. The cart and the form stay.
    const blockText = pricingLoaded
      ? settingsBlockText(gymSettings, settingsFromCache)
      : SETTINGS_LOADING_TEXT;
    if (blockText) {
      showToast(blockText, 'error');
      return;
    }
    const errs = {};
    if (cartItems.length === 0) errs.product = 'Please add at least one product';
    const custName = supplementForm.customerName.trim();
    if (!custName) errs.customerName = 'Customer name is required';
    else if (!NAME_REGEX.test(custName)) {
      errs.customerName = 'Name must contain 2–50 letters only';
    }
    const whatsapp = supplementForm.customerWhatsapp.trim();
    if (whatsapp && !PHONE_REGEX.test(whatsapp)) {
      errs.customerWhatsapp = 'WhatsApp number must be exactly 10 digits';
    }
    if (supplementForm.paymentStatus === 'PARTIAL' || supplementForm.paidAmount !== '') {
      const paidErr = validatePaidAmount(supplementForm.paidAmount, supplementTotal);
      if (paidErr) errs.paidAmount = paidErr;
    }
    if (supplementForm.paymentStatus === 'PARTIAL') {
      const paidMissing = paidMissingError(supplementForm.paidAmount, supplementTotal);
      if (paidMissing) errs.paidAmount = paidMissing;
    }
    if (additionalInput < 0) errs.additional = 'Additional amount cannot be negative';
    if (Object.keys(errs).length > 0) {
      setSaleErrors(errs);
      scrollToFirstError(errs, (_key, message) => {
        showToast(message, 'error');
      });
      return;
    }
    setSaleErrors({});

    for (const item of cartItems) {
      const product = supplements.find((p) => p.id === item.id);
      if (product) {
        const available = getAvailableStock(product);
        if (item.quantity > available) {
          showToast(`Only ${available} in stock for ${item.productName}`, 'error');
          return;
        }
      }
    }

    // Status PAID with an empty amount means fully paid.
    const paidAmt =
      supplementForm.paymentStatus === 'PAID' && supplementForm.paidAmount === ''
        ? supplementTotal
        : parseFloat(supplementForm.paidAmount) || 0;
    let status = 'PENDING';
    if (paidAmt >= supplementTotal) status = 'PAID';
    else if (paidAmt > 0) status = 'PARTIAL';

    const stockSteps = cartItems.map((item) => ({
      method: 'POST',
      path: `/api/proteins/${item.id}/adjust-stock`,
      body: {
        adjustment: -item.quantity,
        reason: 'Sale',
      },
      entityType: 'supplement_stock',
      label: `Supplement stock: ${item.productName || 'Item'} (-${item.quantity})`,
    }));

    const invoiceStep = {
      method: 'POST',
      path: '/api/invoices',
      body: {
        customerName: custName,
        customerWhatsapp: whatsapp || null,
        customerPhone: whatsapp || null,
        invoiceType: 'Protein',
        items: cartItems.map((i) => ({
          description: `${i.brand} - ${i.productName}${i.flavour ? ' (' + i.flavour + ')' : ''}${
            i.weight ? ' - ' + formatWeight(i.weight) : ''
          }`,
          quantity: i.quantity,
          rate: i.price,
          amount: i.price * i.quantity,
          proteinStockId: i.id,
        })).concat(
          // No proteinStockId: this line does not change stock.
          additionalNum > 0
            ? [
                {
                  description: 'Additional amount',
                  quantity: 1,
                  rate: additionalNum,
                  amount: additionalNum,
                },
              ]
            : []
        ),
        subTotal: roundMoney(supplementSubtotal + additionalNum),
        tax: 0,
        discount: supplementDiscountNum,
        total: supplementTotal,
        status,
        paymentMode: supplementForm.paymentMode || 'CASH',
        paidAmount: paidAmt,
        termsAndConditions: proteinTerms,
      },
      entityType: 'supplement_invoice',
      label: `Supplement sale: ${custName} (₹${supplementTotal})`,
    };

    setSubmitting(true);
    try {
      const res = await api.postGroup([invoiceStep, ...stockSteps]);

      if (res.ok) {
        // The invoice can be made online when the network drops at a stock step.
        const stockWaits = res.queued && res.partialCompletedCount >= 1;
        if (res.queued && !stockWaits) {
          showToast(...(await offlineSavedToast(gymId, supplementTotal)), 6000);
          resetSupplementForm();
        } else {
          if (stockWaits) {
            showToast('Bill saved. The stock update waits for internet.', 'warning', 6000);
          }
          fetchSupplements();
          const createdInvoice = res.results?.[0]?.data || null;
          const resolvedTotal = createdInvoice?.total ?? supplementTotal;
          const resolvedPaid = createdInvoice?.paidAmount ?? paidAmt;
          setSuccessModalData({
            type: 'supplement',
            invoicePayload: {
              ...(createdInvoice || {}),
              createdBy:
                createdInvoice?.latestInvoiceCreatedBy ||
                createdInvoice?.createdBy ||
                createdInvoice?.invoice?.createdBy ||
                currentUserDisplayName,
              gstPercent: createdInvoice?.gstPercent ?? null,
              gstAmount: createdInvoice?.gstAmount ?? null,
              customerName: createdInvoice?.customerName || custName,
              customerWhatsapp: whatsapp || createdInvoice?.customerPhone || null,
              customerPhone: createdInvoice?.customerPhone || whatsapp || null,
              invoiceDate: createdInvoice?.invoiceDate || new Date().toISOString(),
              subTotal: createdInvoice?.subTotal ?? invoiceStep.body.subTotal,
              tax: createdInvoice?.tax ?? 0,
              discount: createdInvoice?.discount ?? supplementDiscountNum,
              total: resolvedTotal,
              paidAmount: resolvedPaid,
              balance:
                createdInvoice?.balance ??
                Math.max(0, Number(resolvedTotal) - Number(resolvedPaid)),
              paymentMode: createdInvoice?.paymentMode || supplementForm.paymentMode || 'CASH',
              status: createdInvoice?.status || status,
              billType: 'Protein',
              items:
                Array.isArray(createdInvoice?.items) && createdInvoice.items.length > 0
                  ? createdInvoice.items
                  : invoiceStep.body.items,
            },
            member: null,
            invoiceId: createdInvoice?.id || null,
            termsPoints: proteinTerms,
            phone: whatsapp || createdInvoice?.customerPhone || '',
            templateType: 'Protein',
            memberName: createdInvoice?.customerName || custName,
            amount: resolvedTotal,
          });
        }
      } else {
        showToast(
          api.extractErrorMessage(res.data, res.error || 'Failed to record supplement sale'),
          'error'
        );
      }
    } catch (_) {
      showToast('Error recording sale', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  // Computed display helpers for Admission & Renewal
  const admissionPlanOptions = planTypes.map((p) => ({ label: p, value: p }));
  const admissionPeriodOptions = getPlanPeriods(memberMatrix, admissionForm.PlanType).map((p) => ({
    label: p,
    value: p,
  }));
  const admissionPtOptions = [
    { label: 'None', value: '' },
    ...ptPlans.map((p) => ({ label: p, value: p })),
  ];
  const admissionTotalNum = parseFloat(admissionForm.LastPaymentAmount) || 0;
  const admissionPaidEmpty = admissionForm.paidAmount === '';
  const admissionPaidNum = parseFloat(admissionForm.paidAmount) || 0;
  const admissionPendingAmt = admissionPaidEmpty ? 0 : Math.max(0, admissionTotalNum - admissionPaidNum);
  const admissionPtAmt = admissionForm.ptPlanType ? parseFloat(admissionForm.ptAmount) || 0 : 0;

  const admissionSumBefore = roundMoney(
    admissionBasePrice +
      (applyAdmissionFee ? parseFloat(admissionForm.admissionPrice) || 0 : 0) +
      admissionPtAmt
  );
  const admissionDiscount = getFormDiscount(
    admissionSumBefore,
    admissionForm.LastPaymentAmount,
    admissionBasePrice > 0
  );

  const renewalPlanOptions = planTypes.map((p) => ({ label: p, value: p }));
  const renewalPeriodOptions = getPlanPeriods(memberMatrix, renewalForm.PlanType).map((p) => ({
    label: p,
    value: p,
  }));
  const renewalPtOptions = [
    { label: 'None', value: '' },
    ...ptPlans.map((p) => ({ label: p, value: p })),
  ];
  const renewalTotalNum = parseFloat(renewalForm.LastPaymentAmount) || 0;
  const renewalPaidEmpty = renewalForm.paidAmount === '';
  const renewalPaidNum = parseFloat(renewalForm.paidAmount) || 0;
  const renewalPendingAmt = renewalPaidEmpty ? 0 : Math.max(0, renewalTotalNum - renewalPaidNum);
  const renewalPtAmt = renewalForm.ptPlanType ? parseFloat(renewalForm.ptAmount) || 0 : 0;

  const renewalSumBefore = roundMoney(renewalBasePrice + renewalPtAmt);
  const renewalDiscount = getFormDiscount(
    renewalSumBefore,
    renewalForm.LastPaymentAmount,
    renewalBasePrice > 0
  );

  const specProduct = highlightedProduct
    ? supplements.find((p) => p.id === highlightedProduct.id) || highlightedProduct
    : null;

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <Header title="Billing & POS" onOpenDrawer={() => setIsDrawerOpen(true)} />

      <MobileDrawer
        isOpen={isDrawerOpen}
        onClose={() => setIsDrawerOpen(false)}
        navigation={navigation}
        currentRoute="Billing"
      />

      {/* Segmented Tab Navigation */}
      <View
        style={[
          styles.tabBarWrapper,
          { backgroundColor: theme.colors.surface, borderBottomColor: theme.colors.border },
        ]}
      >
        <ScrollView
          ref={tabBarScrollRef}
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.tabBar}
        >
          {[
            { id: 'admission', label: 'Admission', icon: 'person-add-outline' },
            { id: 'readmission', label: 'Re-Admission', icon: 'person-outline' },
            { id: 'renewal', label: 'Renewal', icon: 'refresh-outline' },
            ...(!isStaff ? [{ id: 'pending', label: 'Pending', icon: 'time-outline' }] : []),
            ...(!supplementsForbidden
              ? [{ id: 'supplement', label: 'Supplement', icon: 'cube-outline' }]
              : []),
          ].map((tab) => {
            const isActive = activeTab === tab.id;
            return (
              <TouchableOpacity
                key={tab.id}
                testID={`billing-tab-${tab.id}`}
                onLayout={(e) => {
                  tabLayoutsRef.current[tab.id] = e.nativeEvent.layout;
                  if (tab.id === activeTab) {
                    scrollActiveTabIntoView(tab.id);
                  }
                }}
                onPress={() => setActiveTab(tab.id)}
                style={[
                  styles.tabItem,
                  isActive && {
                    backgroundColor: colors.primaryMuted,
                    borderColor: colors.primary,
                  },
                ]}
              >
                <Ionicons
                  name={tab.icon}
                  size={16}
                  color={isActive ? colors.primary : theme.colors.textMuted}
                  style={{ marginRight: 6 }}
                />
                <Text
                  style={[
                    styles.tabLabel,
                    {
                      color: isActive ? colors.primary : theme.colors.textMuted,
                      fontWeight: isActive ? '700' : '500',
                    },
                  ]}
                >
                  {tab.label}
                </Text>
              </TouchableOpacity>
            );
          })}
        </ScrollView>
      </View>

      <KeyboardAvoidingView
        behavior="padding"
        style={{ flex: 1 }}
      >
        <ScrollView
          ref={scrollViewRef}
          contentContainerStyle={styles.scrollContent}
          keyboardShouldPersistTaps="handled"
        >
          {/* TAB 1: NEW ADMISSION */}
          {activeTab === 'admission' && (
            <View
              style={[
                styles.card,
                { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
              ]}
            >
              <View style={styles.cardHeaderRow}>
                <View style={{ flex: 1 }}>
                  <Text style={[styles.cardTitle, { color: theme.colors.text }]}>
                    New Member Admission
                  </Text>
                  <Text style={[styles.cardSubtitle, { color: theme.colors.textDim }]}>
                    Register a new member and create their invoice
                  </Text>
                </View>
                <View
                  testID="admission-client-no"
                  style={[
                    styles.clientBadge,
                    {
                      backgroundColor: theme.colors.surfaceElevated,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Text style={[styles.clientBadgeLabel, { color: theme.colors.textDim }]}>
                    CLIENT NO
                  </Text>
                  <Text style={[styles.clientBadgeValue, { color: colors.primary }]}>
                    {clientNumber != null ? String(clientNumber) : 'Auto'}
                  </Text>
                </View>
              </View>

              {pricingFromCache && (
                <Text
                  testID="admission-cached-note"
                  style={{ color: theme.colors.textDim, fontSize: 12, marginBottom: 8 }}
                >
                  Offline - showing saved pricing & terms
                </Text>
              )}

              <SettingsNeeded
                testID="admission-settings-error"
                message={
                  pricingLoaded
                    ? billBlockText(admissionForm.PlanPeriod) ||
                      (memberMatrixFailed ? PRICES_FAILED_TEXT : '')
                    : ''
                }
                onRetry={loadSharedBillingConfig}
              />

              <PhotoPicker
                testID="admission-photo-picker"
                label=""
                value={admissionPhoto?.uri || null}
                name={admissionForm.Name}
                onChange={setAdmissionPhoto}
                onRemove={() => setAdmissionPhoto(null)}
              />

              <View ref={registerField('Name')} collapsable={false}>
                <Input
                  testID="admission-name-input"
                  label="Full Name"
                  placeholder="e.g. John Doe"
                  value={admissionForm.Name}
                  onChangeText={(t) => {
                    setAdmissionForm((p) => ({ ...p, Name: t.slice(0, 50) }));
                    clearAdmissionError('Name');
                  }}
                  error={admissionErrors.Name}
                  errorTestID="error-admission-name"
                  required
                />
              </View>

              <View style={styles.twoCol}>
                <View ref={registerField('Gender')} collapsable={false} style={{ flex: 1, marginRight: 8 }}>
                  <SelectField
                    testID="admission-gender-select"
                    label="Gender"
                    placeholder="Select Gender"
                    value={admissionForm.Gender}
                    options={GENDER_OPTIONS}
                    onChange={(v) => {
                      setAdmissionForm((p) => ({ ...p, Gender: v }));
                      clearAdmissionError('Gender');
                    }}
                    error={admissionErrors.Gender}
                    errorTestID="error-admission-gender"
                    required
                  />
                </View>
                <View ref={registerField('Age')} collapsable={false} style={{ flex: 1 }}>
                  <Input
                    testID="admission-age-input"
                    label="Age"
                    placeholder="Years"
                    keyboardType="numeric"
                    value={admissionForm.Age}
                    onChangeText={(t) => {
                      setAdmissionForm((p) => ({ ...p, Age: t }));
                      clearAdmissionError('Age');
                    }}
                    error={admissionErrors.Age}
                    errorTestID="error-admission-age"
                    required
                  />
                </View>
              </View>

              <View style={styles.twoCol}>
                <View ref={registerField('height')} collapsable={false} style={{ flex: 1, marginRight: 8 }}>
                  <Input
                    testID="admission-height-input"
                    label="Height (ft)"
                    placeholder="e.g. 5.8"
                    keyboardType="decimal-pad"
                    value={admissionForm.height}
                    onChangeText={(t) => {
                      setAdmissionForm((p) => ({ ...p, height: t }));
                      clearAdmissionError('height');
                    }}
                    error={admissionErrors.height}
                    errorTestID="error-admission-height"
                  />
                </View>
                <View ref={registerField('weight')} collapsable={false} style={{ flex: 1 }}>
                  <Input
                    testID="admission-weight-input"
                    label="Weight (kg)"
                    placeholder="e.g. 70"
                    keyboardType="numeric"
                    value={admissionForm.weight}
                    onChangeText={(t) => {
                      setAdmissionForm((p) => ({ ...p, weight: t }));
                      clearAdmissionError('weight');
                    }}
                    error={admissionErrors.weight}
                    errorTestID="error-admission-weight"
                  />
                </View>
              </View>

              <Input
                testID="admission-address-input"
                label="Address"
                placeholder="Enter address..."
                value={admissionForm.Address}
                onChangeText={(t) => setAdmissionForm((p) => ({ ...p, Address: t.slice(0, 150) }))}
                multiline
                numberOfLines={2}
              />

              <View ref={registerField('Aadhaar')} collapsable={false}>
                <Input
                  testID="admission-aadhaar-input"
                  label="Aadhaar Number"
                  placeholder="12-digit Aadhaar (optional)"
                  keyboardType="numeric"
                  value={admissionForm.Aadhaar}
                  onChangeText={(t) => {
                    setAdmissionForm((p) => ({ ...p, Aadhaar: t.slice(0, 12) }));
                    clearAdmissionError('Aadhaar');
                  }}
                  error={admissionErrors.Aadhaar}
                  errorTestID="error-admission-aadhaar"
                />
              </View>

              <View style={styles.twoCol}>
                <View ref={registerField('Mobile')} collapsable={false} style={{ flex: 1, marginRight: 8 }}>
                  <Input
                    testID="admission-mobile-input"
                    label="Mobile No"
                    placeholder="10-digit mobile"
                    keyboardType="phone-pad"
                    leftIcon={
                      <Text style={[styles.countryPrefix, { color: theme.colors.textMuted }]}>
                        {countryCode}
                      </Text>
                    }
                    value={admissionForm.Mobile}
                    onChangeText={(t) => {
                      const clean = t.slice(0, 10);
                      setAdmissionForm((p) => {
                        const whatsappUnchanged = !p.Whatsapp || p.Whatsapp === p.Mobile;
                        return {
                          ...p,
                          Mobile: clean,
                          ...(whatsappUnchanged ? { Whatsapp: clean } : {}),
                        };
                      });
                      clearAdmissionError('Mobile');
                    }}
                    error={admissionErrors.Mobile}
                    errorTestID="error-admission-mobile"
                    required
                  />
                </View>
                <View ref={registerField('Whatsapp')} collapsable={false} style={{ flex: 1 }}>
                  <Input
                    testID="admission-whatsapp-input"
                    label="WhatsApp No"
                    placeholder="10-digit WhatsApp"
                    keyboardType="phone-pad"
                    leftIcon={
                      <Text style={[styles.countryPrefix, { color: theme.colors.textMuted }]}>
                        {countryCode}
                      </Text>
                    }
                    value={admissionForm.Whatsapp}
                    onChangeText={(t) => {
                      setAdmissionForm((p) => ({ ...p, Whatsapp: t.slice(0, 10) }));
                      clearAdmissionError('Whatsapp');
                    }}
                    error={admissionErrors.Whatsapp}
                    errorTestID="error-admission-whatsapp"
                  />
                </View>
              </View>

              <View style={styles.twoCol}>
                <View ref={registerField('PlanType')} collapsable={false} style={{ flex: 1, marginRight: 8 }}>
                  <SelectField
                    testID="admission-plan-select"
                    label="Gym Plan"
                    placeholder="Select Plan"
                    emptyText={
                      memberMatrixFailed
                        ? 'Plan prices did not load. Connect to the internet.'
                        : !pricingLoaded
                        ? 'Plan prices are not loaded yet.'
                        : 'No plans yet. Add a plan in Settings first.'
                    }
                    value={admissionForm.PlanType}
                    options={admissionPlanOptions}
                    onChange={(plan) => {
                      const validPeriods = getPlanPeriods(memberMatrix, plan);
                      setAdmissionForm((p) => ({
                        ...p,
                        PlanType: plan,
                        PlanPeriod: validPeriods.includes(p.PlanPeriod) ? p.PlanPeriod : '',
                      }));
                      clearAdmissionError('PlanType');
                    }}
                    error={admissionErrors.PlanType}
                    errorTestID="error-admission-plan"
                    required
                  />
                </View>
                <View ref={registerField('PlanPeriod')} collapsable={false} style={{ flex: 1 }}>
                  <SelectField
                    testID="admission-period-select"
                    label="Duration"
                    placeholder={admissionForm.PlanType ? 'Select Duration' : 'Select Plan first'}
                    value={admissionForm.PlanPeriod}
                    options={admissionPeriodOptions}
                    disabled={!admissionForm.PlanType}
                    onChange={(period) => {
                      setAdmissionForm((p) => ({ ...p, PlanPeriod: period }));
                      clearAdmissionError('PlanPeriod');
                    }}
                    error={admissionErrors.PlanPeriod}
                    errorTestID="error-admission-period"
                    required
                  />
                </View>
              </View>

              <View ref={registerField('DateOfJoining')} collapsable={false}>
                <DateField
                  testID="admission-join-date"
                  label="Join Date"
                  value={admissionForm.DateOfJoining}
                  onChange={(d) => {
                    setAdmissionForm((p) => ({ ...p, DateOfJoining: d }));
                    clearAdmissionError('DateOfJoining');
                  }}
                  error={admissionErrors.DateOfJoining}
                  errorTestID="error-admission-join-date"
                  required
                />
              </View>

              <View style={styles.twoCol}>
                <View
                  testID="admission-next-due-date"
                  style={[
                    styles.readonlyBox,
                    {
                      backgroundColor: theme.colors.surfaceElevated,
                      borderColor: theme.colors.border,
                      flex: 1,
                      marginRight: 8,
                    },
                  ]}
                >
                  <Text style={[styles.readonlyBoxLabel, { color: theme.colors.textDim }]}>
                    Next Due Date
                  </Text>
                  <Text style={[styles.readonlyBoxVal, { color: theme.colors.text }]}>
                    {admissionForm.NextDuedate || '—'}
                  </Text>
                </View>
                <View
                  testID="admission-expiry-date"
                  style={[
                    styles.readonlyBox,
                    {
                      backgroundColor: theme.colors.surfaceElevated,
                      borderColor: theme.colors.border,
                      flex: 1,
                    },
                  ]}
                >
                  <Text style={[styles.readonlyBoxLabel, { color: theme.colors.textDim }]}>
                    Admission Expiry
                  </Text>
                  <Text style={[styles.readonlyBoxVal, { color: theme.colors.text }]}>
                    {admissionForm.MembershipExpiryDate ||
                      (admissionForm.PlanPeriod === 'Daily' ? 'N/A (Daily)' : '—')}
                  </Text>
                </View>
              </View>

              {enablePersonalTraining && ptPlans.length > 0 && (
                <SelectField
                  testID="admission-pt-select"
                  label="Personal Training"
                  placeholder="None"
                  value={admissionForm.ptPlanType}
                  options={admissionPtOptions}
                  onChange={(pt) => setAdmissionForm((p) => ({ ...p, ptPlanType: pt }))}
                />
              )}

              {/* Bill Summary */}
              <View
                style={[
                  styles.summaryBox,
                  {
                    backgroundColor: theme.colors.surfaceElevated,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Text style={[styles.summaryHeading, { color: theme.colors.text }]}>BILL SUMMARY</Text>

                <View style={styles.summaryLineRow}>
                  <Text style={[styles.summaryLineLabel, { color: theme.colors.textMuted }]}>
                    Base Plan Price{' '}
                    {admissionForm.PlanType
                      ? `(${admissionForm.PlanType} - ${admissionForm.PlanPeriod || '-'})`
                      : ''}
                  </Text>
                  <Text
                    testID="admission-base-price"
                    style={[styles.summaryLineValue, { color: theme.colors.text }]}
                  >
                    ₹{admissionBasePrice.toLocaleString('en-IN')}
                  </Text>
                </View>

                <View style={styles.switchRow}>
                  <Text style={[styles.fieldLabel, { color: theme.colors.text, marginBottom: 0 }]}>
                    Apply Admission Fee
                  </Text>
                  <Switch
                    testID="admission-apply-admission-switch"
                    value={applyAdmissionFee}
                    onValueChange={setApplyAdmissionFee}
                    thumbColor={applyAdmissionFee ? colors.primary : '#f4f3f4'}
                    trackColor={{ false: '#767577', true: `${colors.primary}50` }}
                  />
                </View>

                <View style={styles.twoCol}>
                  <Input
                    testID="admission-fee-input"
                    label="Admission Fee (₹)"
                    keyboardType="numeric"
                    editable={applyAdmissionFee}
                    value={admissionForm.admissionPrice}
                    onChangeText={(t) => {
                      feeTypedRef.current = true;
                      setAdmissionForm((p) => ({ ...p, admissionPrice: t }));
                    }}
                    containerStyle={{ flex: 1 }}
                  />
                </View>

                {admissionForm.ptPlanType && admissionPtAmt > 0 && (
                  <View style={[styles.summaryLineRow, { marginBottom: 10 }]}>
                    <Text style={[styles.summaryLineLabel, { color: theme.colors.textMuted }]}>
                      Personal Training ({admissionForm.ptPlanType})
                    </Text>
                    <Text
                      testID="admission-pt-amount"
                      style={[styles.summaryLineValue, { color: theme.colors.text }]}
                    >
                      ₹{admissionPtAmt.toLocaleString('en-IN')}
                    </Text>
                  </View>
                )}

                <Input
                  testID="admission-discount-input"
                  label="Discount (₹)"
                  keyboardType="numeric"
                  placeholder="0"
                  editable={admissionBasePrice > 0}
                  value={
                    admissionForm.discountInput ??
                    (admissionDiscount > 0 ? String(admissionDiscount) : '')
                  }
                  onChangeText={(t) =>
                    setAdmissionForm((p) => ({ ...p, ...applyFormDiscount(t, admissionSumBefore, p) }))
                  }
                />

                <Input
                  testID="admission-total-payable"
                  label="Total Payable (₹)"
                  keyboardType="numeric"
                  value={admissionForm.LastPaymentAmount}
                  onChangeText={(t) => {
                    setAdmissionForm((p) => ({
                      ...p,
                      LastPaymentAmount: t,
                      paidAmount: followPaid(p, t),
                      discountInput: null,
                    }));
                  }}
                />

                <View ref={registerField('paidAmount')} collapsable={false}>
                  <Input
                    testID="admission-paid-amount-input"
                    label="Paid Amount (₹)"
                    keyboardType="numeric"
                    value={admissionForm.paidAmount}
                    onChangeText={(t) => {
                      // An empty field follows the total again.
                      setAdmissionForm((p) => ({ ...p, paidAmount: t, paidTouched: t !== '' }));
                      clearAdmissionError('paidAmount');
                    }}
                    error={
                      admissionErrors.paidAmount ||
                      paidMissingError(admissionForm.paidAmount, admissionForm.LastPaymentAmount) ||
                      paidOverTotalError(admissionForm)
                    }
                    errorTestID="error-admission-paid"
                    containerStyle={{
                      marginTop: 10,
                      marginBottom: admissionPendingAmt > 0 ? 8 : 0,
                    }}
                  />
                </View>

                <MoneySummary
                  testID="admission-money-summary"
                  rows={[
                    { label: 'Subtotal', value: admissionTotalNum + admissionDiscount },
                    { label: 'Discount', value: admissionDiscount, minus: true },
                    { label: 'Total', value: admissionTotalNum, strong: true },
                    { label: 'Paid', value: admissionPaidEmpty ? null : admissionPaidNum },
                    { label: 'Due', value: admissionPaidEmpty ? null : admissionPendingAmt, testID: 'admission-due' },
                  ]}
                />

                {admissionPendingAmt > 0 && (
                  <Text
                    testID="admission-pending-balance"
                    style={[styles.pendingNotice, { color: colors.danger }]}
                  >
                    Pending Balance: ₹{admissionPendingAmt.toLocaleString('en-IN')}
                  </Text>
                )}
              </View>

              <View style={styles.paymentModeSection}>
                <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>Payment Mode</Text>
                <View testID="admission-payment-mode" style={styles.modePillRow}>
                  {PAYMENT_MODES.map((mode) => {
                    const active = admissionForm.paymentMode === mode;
                    return (
                      <TouchableOpacity
                        key={mode}
                        testID={`admission-payment-mode-${mode}`}
                        activeOpacity={0.75}
                        hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
                        accessibilityRole="radio"
                        accessibilityState={{ selected: active, checked: active }}
                        onPress={() => setAdmissionForm((p) => ({ ...p, paymentMode: mode }))}
                        style={[
                          styles.modePill,
                          {
                            backgroundColor: active ? colors.primary : theme.colors.surfaceElevated,
                            borderColor: active ? colors.primary : theme.colors.border,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.modePillText,
                            {
                              color: active ? '#fff' : theme.colors.text,
                              fontWeight: active ? '700' : '500',
                            },
                          ]}
                        >
                          {mode}
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
              </View>

              <Input
                testID="admission-remarks-input"
                label="Remarks"
                placeholder="Optional notes"
                value={admissionForm.Remark}
                onChangeText={(t) => setAdmissionForm((p) => ({ ...p, Remark: t.slice(0, 200) }))}
                multiline
                numberOfLines={2}
              />

              {admissionTerms.length > 0 && (
                <View
                  testID="admission-terms-list"
                  style={[
                    styles.termsBox,
                    {
                      backgroundColor: theme.colors.surfaceElevated,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>
                    Terms & Conditions
                  </Text>
                  {admissionTerms.map((term, idx) => (
                    <Text key={term.id || idx} style={[styles.termItem, { color: theme.colors.textMuted }]}>
                      • {term.text}
                    </Text>
                  ))}
                </View>
              )}

              <View ref={registerField('agreeTerms')} collapsable={false} style={styles.termsRow}>
                <Switch
                  testID="admission-agree-terms-switch"
                  value={!!admissionForm.agreeTerms}
                  onValueChange={(v) => {
                    setAdmissionForm((p) => ({ ...p, agreeTerms: v }));
                    clearAdmissionError('agreeTerms');
                  }}
                  thumbColor={admissionForm.agreeTerms ? colors.primary : '#f4f3f4'}
                  trackColor={{ false: '#767577', true: `${colors.primary}50` }}
                />
                <Text style={[styles.termsText, { color: theme.colors.textMuted }]}>
                  {admissionTerms.length > 0
                    ? 'I agree to the terms and conditions outlined above.'
                    : 'I agree to the terms and conditions.'}
                </Text>
              </View>

              <Button
                testID="admission-submit-btn"
                title="Confirm"
                loading={submitting}
                onPress={handleSubmitAdmission}
                style={{ marginTop: 8 }}
              />

              {queuedAdmissions.length > 0 && (
                <View style={{ marginTop: 18 }}>
                  <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>
                    Waiting to sync
                  </Text>
                  {queuedAdmissions.map((item) => {
                    const body = item.parsedBody || {};
                    const amount = Number(body.LastPaymentAmount ?? body.paidAmount) || 0;
                    const badge = getQueuedBadgeProps(item.status);
                    return (
                      <TouchableOpacity
                        key={item.id}
                        testID="queued-admission-row"
                        activeOpacity={0.8}
                        onPress={() => navigation?.navigate?.('SyncStatus')}
                        style={[
                          styles.pendingSaleRow,
                          {
                            backgroundColor: theme.colors.surfaceElevated,
                            borderColor: 'rgba(245, 158, 11, 0.4)',
                          },
                        ]}
                      >
                        <View style={{ flex: 1 }}>
                          <Text
                            style={[styles.pendingSaleTitle, { color: theme.colors.text }]}
                            numberOfLines={1}
                          >
                            {body.Name || 'Member'} • ₹{amount.toLocaleString('en-IN')}
                          </Text>
                          <Text
                            style={[styles.pendingSaleSub, { color: theme.colors.textMuted }]}
                            numberOfLines={1}
                          >
                            {body.PlanType ? `${body.PlanType} • ` : ''}
                            {body.PlanPeriod || 'Admission'} • {body.paymentMode || 'CASH'}
                          </Text>
                        </View>
                        <Badge label={badge.label} type={badge.type} size="sm" />
                      </TouchableOpacity>
                    );
                  })}
                </View>
              )}
            </View>
          )}

          {/* TAB 2: RE-ADMISSION */}
          {activeTab === 'readmission' && (
            <ReAdmissionTab
              navigation={navigation}
              registerField={registerField}
              scrollToFirstError={scrollToFirstError}
            />
          )}

          {/* TAB 3: RENEWAL */}
          {activeTab === 'renewal' && (
            <View
              style={[
                styles.card,
                { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
              ]}
            >
              <Text style={[styles.cardTitle, { color: theme.colors.text }]}>Membership Renewal</Text>
              <Text style={[styles.cardSubtitle, { color: theme.colors.textDim }]}>
                Search member to extend membership
              </Text>

              {pricingFromCache && (
                <Text
                  testID="renewal-cached-note"
                  style={{ color: theme.colors.textDim, fontSize: 12, marginBottom: 8 }}
                >
                  Offline - showing saved pricing & terms
                </Text>
              )}

              <SettingsNeeded
                testID="renewal-settings-error"
                message={
                  pricingLoaded
                    ? billBlockText(renewalForm.PlanPeriod) ||
                      (memberMatrixFailed ? PRICES_FAILED_TEXT : '')
                    : ''
                }
                onRetry={loadSharedBillingConfig}
              />

              {!selectedRenewalMember ? (
                <>
                  <Input
                    testID="renewal-search-input"
                    placeholder="Search member by name, phone, or Client ID..."
                    value={renewalSearch}
                    onChangeText={handleSearchRenewal}
                    leftIcon={<Ionicons name="search" size={18} color={theme.colors.textDim} />}
                  />

                  {searchedMembers.length > 0 && (
                    <View
                      style={[
                        styles.searchResultsBox,
                        { borderColor: theme.colors.border, backgroundColor: theme.colors.surfaceElevated },
                      ]}
                    >
                      {searchedMembers.map((m, index) => (
                        <TouchableOpacity
                          key={m.id || index}
                          testID={`renewal-result-${index}`}
                          onPress={() => handleSelectRenewalMember(m)}
                          style={[styles.memberSearchItem, { borderBottomColor: theme.colors.border }]}
                        >
                          <View style={{ flex: 1, marginRight: 8 }}>
                            <Text style={[styles.searchMemberName, { color: theme.colors.text }]}>
                              {m.Name}
                            </Text>
                            <Text style={[styles.searchMemberSub, { color: theme.colors.textDim }]}>
                              ID #{m.MembershipReceiptnumber || '-'} • {m.Mobile || 'No phone'} • Due:{' '}
                              {m.NextDuedate?.split('T')[0] || 'N/A'}
                            </Text>
                          </View>
                          <Ionicons name="add-circle" size={24} color={colors.primary} />
                        </TouchableOpacity>
                      ))}
                    </View>
                  )}
                </>
              ) : (
                <View style={styles.selectedMemberBox}>
                  <View
                    testID="renewal-selected-banner"
                    style={[styles.selectedHeader, { backgroundColor: `${colors.primary}15`, alignItems: 'center' }]}
                  >
                    <View style={{ marginRight: 12 }}>
                      <PhotoPicker
                        testID="renewal-photo-picker"
                        label=""
                        value={renewalPhoto?.uri || selectedRenewalMember?.imageUrl || null}
                        name={selectedRenewalMember?.Name || ''}
                        onChange={setRenewalPhoto}
                        onRemove={() => setRenewalPhoto(null)}
                      />
                    </View>
                    <View style={{ flex: 1, marginRight: 8 }}>
                      <Text style={[styles.selectedName, { color: colors.primary }]}>
                        {selectedRenewalMember.Name}
                      </Text>
                      <Text style={[styles.selectedExpiry, { color: theme.colors.textMuted }]}>
                        ID: {selectedRenewalMember.MembershipReceiptnumber || '-'} •{' '}
                        {selectedRenewalMember.PlanType || 'N/A'}{' '}
                        {selectedRenewalMember.PlanPeriod || ''} • Last Due:{' '}
                        {renewalForm.LastExpiryDate || 'N/A'}
                      </Text>
                    </View>
                    <TouchableOpacity
                      testID="renewal-clear-member-btn"
                      onPress={() => {
                        setSelectedRenewalMember(null);
                        setRenewalForm(createEmptyRenewalForm());
                        setRenewalErrors({});
                      }}
                    >
                      <Ionicons name="close-circle" size={22} color={colors.danger} />
                    </TouchableOpacity>
                  </View>

                  <View style={styles.twoCol}>
                    <View ref={registerField('PlanType')} collapsable={false} style={{ flex: 1, marginRight: 8 }}>
                      <SelectField
                        testID="renewal-plan-select"
                        label="Plan"
                        placeholder="Select Plan"
                        emptyText={
                          memberMatrixFailed
                            ? 'Plan prices did not load. Connect to the internet.'
                            : !pricingLoaded
                            ? 'Plan prices are not loaded yet.'
                            : 'No plans yet. Add a plan in Settings first.'
                        }
                        value={renewalForm.PlanType}
                        options={renewalPlanOptions}
                        onChange={(plan) => {
                          const validPeriods = getPlanPeriods(memberMatrix, plan);
                          setRenewalForm((p) => ({
                            ...p,
                            PlanType: plan,
                            PlanPeriod: validPeriods.includes(p.PlanPeriod) ? p.PlanPeriod : '',
                          }));
                          setRenewalErrors((e) =>
                            e.PlanType || e.PlanPeriod
                              ? { ...e, PlanType: undefined, PlanPeriod: undefined }
                              : e
                          );
                        }}
                        error={renewalErrors.PlanType}
                        errorTestID="error-renewal-plan"
                        required
                      />
                    </View>
                    <View ref={registerField('PlanPeriod')} collapsable={false} style={{ flex: 1 }}>
                      <SelectField
                        testID="renewal-period-select"
                        label="Duration"
                        placeholder={renewalForm.PlanType ? 'Select Duration' : 'Select Plan first'}
                        value={renewalForm.PlanPeriod}
                        options={renewalPeriodOptions}
                        disabled={!renewalForm.PlanType}
                        onChange={(period) => {
                          setRenewalForm((p) => ({ ...p, PlanPeriod: period }));
                          setRenewalErrors((e) => (e.PlanPeriod ? { ...e, PlanPeriod: undefined } : e));
                        }}
                        error={renewalErrors.PlanPeriod}
                        errorTestID="error-renewal-period"
                        required
                      />
                    </View>
                  </View>

                  <View style={styles.twoCol}>
                    <View
                      testID="renewal-last-expiry-date"
                      style={[
                        styles.readonlyBox,
                        {
                          backgroundColor: theme.colors.surfaceElevated,
                          borderColor: theme.colors.border,
                          flex: 1,
                          marginRight: 8,
                        },
                      ]}
                    >
                      <Text style={[styles.readonlyBoxLabel, { color: theme.colors.textDim }]}>
                        Last Expiry Date
                      </Text>
                      <Text style={[styles.readonlyBoxVal, { color: theme.colors.text }]}>
                        {renewalForm.LastExpiryDate || '—'}
                      </Text>
                    </View>
                    <View
                      testID="renewal-expiry-date"
                      style={[
                        styles.readonlyBox,
                        {
                          backgroundColor: theme.colors.surfaceElevated,
                          borderColor: theme.colors.border,
                          flex: 1,
                        },
                      ]}
                    >
                      <Text style={[styles.readonlyBoxLabel, { color: theme.colors.textDim }]}>
                        Admission Expiry
                      </Text>
                      <Text style={[styles.readonlyBoxVal, { color: theme.colors.text }]}>
                        {renewalForm.MembershipExpiryDate ||
                          (renewalForm.PlanPeriod === 'Daily' ? 'N/A (Daily)' : '—')}
                      </Text>
                    </View>
                  </View>

                  <View ref={registerField('DateOfRenewal')} collapsable={false}>
                    <DateField
                      testID="renewal-date-input"
                      label="Renewal Date"
                      value={renewalForm.DateOfRenewal}
                      onChange={(d) => {
                        setRenewalForm((p) => ({ ...p, DateOfRenewal: d }));
                        setRenewalErrors((e) =>
                          e.DateOfRenewal ? { ...e, DateOfRenewal: undefined } : e
                        );
                      }}
                      error={renewalErrors.DateOfRenewal}
                      errorTestID="error-renewal-date"
                      required
                    />
                  </View>

                  <View style={styles.twoCol}>
                    <View
                      testID="renewal-next-due-date"
                      style={[
                        styles.readonlyBox,
                        {
                          backgroundColor: theme.colors.surfaceElevated,
                          borderColor: theme.colors.border,
                          flex: 1,
                          marginRight: 8,
                        },
                      ]}
                    >
                      <Text style={[styles.readonlyBoxLabel, { color: theme.colors.textDim }]}>
                        Next Due Date
                      </Text>
                      <Text style={[styles.readonlyBoxVal, { color: theme.colors.text }]}>
                        {renewalForm.NextDuedate || '—'}
                      </Text>
                    </View>
                    <Input
                      testID="renewal-receipt-input"
                      label="Receipt No."
                      placeholder="Renewal Ref#"
                      keyboardType="numeric"
                      value={renewalForm.RenewalReceiptNumber}
                      onChangeText={(t) =>
                        setRenewalForm((p) => ({ ...p, RenewalReceiptNumber: t }))
                      }
                      containerStyle={{ flex: 1 }}
                    />
                  </View>

                  {enablePersonalTraining && ptPlans.length > 0 && (
                    <SelectField
                      testID="renewal-pt-select"
                      label="Personal Training"
                      placeholder="None"
                      value={renewalForm.ptPlanType}
                      options={renewalPtOptions}
                      onChange={(pt) => setRenewalForm((p) => ({ ...p, ptPlanType: pt }))}
                    />
                  )}

                  {/* Bill Summary */}
                  <View
                    style={[
                      styles.summaryBox,
                      {
                        backgroundColor: theme.colors.surfaceElevated,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Text style={[styles.summaryHeading, { color: theme.colors.text }]}>
                      BILL SUMMARY
                    </Text>

                    <View style={styles.summaryLineRow}>
                      <Text style={[styles.summaryLineLabel, { color: theme.colors.textMuted }]}>
                        Plan Price
                      </Text>
                      <Text
                        testID="renewal-base-price"
                        style={[styles.summaryLineValue, { color: theme.colors.text }]}
                      >
                        ₹{renewalBasePrice.toLocaleString('en-IN')}
                      </Text>
                    </View>

                    {renewalForm.ptPlanType && renewalPtAmt > 0 && (
                      <View style={[styles.summaryLineRow, { marginBottom: 10 }]}>
                        <Text style={[styles.summaryLineLabel, { color: theme.colors.textMuted }]}>
                          Personal Training ({renewalForm.ptPlanType})
                        </Text>
                        <Text
                          testID="renewal-pt-amount"
                          style={[styles.summaryLineValue, { color: theme.colors.text }]}
                        >
                          ₹{renewalPtAmt.toLocaleString('en-IN')}
                        </Text>
                      </View>
                    )}

                    <Input
                      testID="renewal-discount-input"
                      label="Discount (₹)"
                      keyboardType="numeric"
                      placeholder="0"
                      editable={renewalBasePrice > 0}
                      value={
                        renewalForm.discountInput ??
                        (renewalDiscount > 0 ? String(renewalDiscount) : '')
                      }
                      onChangeText={(t) =>
                        setRenewalForm((p) => ({ ...p, ...applyFormDiscount(t, renewalSumBefore, p) }))
                      }
                    />

                    <Input
                      testID="renewal-total-payable"
                      label="Total Payable (₹)"
                      keyboardType="numeric"
                      value={renewalForm.LastPaymentAmount}
                      onChangeText={(t) => {
                        setRenewalForm((p) => ({
                          ...p,
                          LastPaymentAmount: t,
                          paidAmount: followPaid(p, t),
                          discountInput: null,
                        }));
                      }}
                    />

                    <View ref={registerField('paidAmount')} collapsable={false}>
                      <Input
                        testID="renewal-paid-amount-input"
                        label="Paid Amount (₹)"
                        keyboardType="numeric"
                        value={renewalForm.paidAmount}
                        onChangeText={(t) => {
                          setRenewalForm((p) => ({ ...p, paidAmount: t, paidTouched: t !== '' }));
                          setRenewalErrors((e) => (e.paidAmount ? { ...e, paidAmount: undefined } : e));
                        }}
                        error={
                      renewalErrors.paidAmount ||
                      paidMissingError(renewalForm.paidAmount, renewalForm.LastPaymentAmount) ||
                      paidOverTotalError(renewalForm)
                    }
                        errorTestID="error-renewal-paid"
                        containerStyle={{
                          marginTop: 10,
                          marginBottom: renewalPendingAmt > 0 ? 8 : 0,
                        }}
                      />
                    </View>

                    <MoneySummary
                      testID="renewal-money-summary"
                      rows={[
                        { label: 'Subtotal', value: renewalTotalNum + renewalDiscount },
                        { label: 'Discount', value: renewalDiscount, minus: true },
                        { label: 'Total', value: renewalTotalNum, strong: true },
                        { label: 'Paid', value: renewalPaidEmpty ? null : renewalPaidNum },
                        { label: 'Due', value: renewalPaidEmpty ? null : renewalPendingAmt, testID: 'renewal-due' },
                      ]}
                    />

                    {renewalPendingAmt > 0 && (
                      <Text
                        testID="renewal-pending-balance"
                        style={[styles.pendingNotice, { color: colors.danger }]}
                      >
                        Pending Balance: ₹{renewalPendingAmt.toLocaleString('en-IN')}
                      </Text>
                    )}
                  </View>

                  <View style={styles.paymentModeSection}>
                    <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>Payment Mode</Text>
                    <View testID="renewal-payment-mode" style={styles.modePillRow}>
                      {PAYMENT_MODES.map((mode) => {
                        const active = renewalForm.paymentMode === mode;
                        return (
                          <TouchableOpacity
                            key={mode}
                            testID={`renewal-payment-mode-${mode}`}
                            onPress={() => setRenewalForm((p) => ({ ...p, paymentMode: mode }))}
                            style={[
                              styles.modePill,
                              {
                                backgroundColor: active
                                  ? colors.primary
                                  : theme.colors.surfaceElevated,
                                borderColor: active ? colors.primary : theme.colors.border,
                              },
                            ]}
                          >
                            <Text
                              style={[
                                styles.modePillText,
                                {
                                  color: active ? '#fff' : theme.colors.text,
                                  fontWeight: active ? '700' : '500',
                                },
                              ]}
                            >
                              {mode}
                            </Text>
                          </TouchableOpacity>
                        );
                      })}
                    </View>
                  </View>

                  <Input
                    testID="renewal-remarks-input"
                    label="Remarks"
                    placeholder="Optional notes"
                    value={renewalForm.Remark}
                    onChangeText={(t) => setRenewalForm((p) => ({ ...p, Remark: t }))}
                  />

                  {renewalTerms.length > 0 && (
                    <View
                      testID="renewal-terms-list"
                      style={[
                        styles.termsBox,
                        {
                          backgroundColor: theme.colors.surfaceElevated,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>
                        Terms & Conditions
                      </Text>
                      {renewalTerms.map((term, idx) => (
                        <Text
                          key={term.id || idx}
                          style={[styles.termItem, { color: theme.colors.textMuted }]}
                        >
                          • {term.text}
                        </Text>
                      ))}
                    </View>
                  )}

                  <View ref={registerField('agreeTerms')} collapsable={false} style={styles.termsRow}>
                    <Switch
                      testID="renewal-agree-terms-switch"
                      value={!!renewalForm.agreeTerms}
                      onValueChange={(v) => {
                        setRenewalForm((p) => ({ ...p, agreeTerms: v }));
                        setRenewalErrors((e) =>
                          e.agreeTerms ? { ...e, agreeTerms: undefined } : e
                        );
                      }}
                      thumbColor={renewalForm.agreeTerms ? colors.primary : '#f4f3f4'}
                      trackColor={{ false: '#767577', true: `${colors.primary}50` }}
                    />
                    <Text style={[styles.termsText, { color: theme.colors.textMuted }]}>
                      {renewalTerms.length > 0
                        ? 'I agree to the terms and conditions outlined above.'
                        : 'I agree to the terms and conditions.'}
                    </Text>
                  </View>

                  <Button
                    testID="renewal-submit-btn"
                    title="Confirm"
                    loading={submitting}
                    onPress={handleSubmitRenewal}
                    style={{ marginTop: 8 }}
                  />
                </View>
              )}

              {queuedRenewals.length > 0 && (
                <View style={{ marginTop: 18 }}>
                  <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>
                    Waiting to sync
                  </Text>
                  {queuedRenewals.map((item) => {
                    const body = item.parsedBody || {};
                    const amount = Number(body.LastPaymentAmount ?? body.paidAmount) || 0;
                    const badge = getQueuedBadgeProps(item.status);
                    return (
                      <TouchableOpacity
                        key={item.id}
                        testID="queued-renewal-row"
                        activeOpacity={0.8}
                        onPress={() => navigation?.navigate?.('SyncStatus')}
                        style={[
                          styles.pendingSaleRow,
                          {
                            backgroundColor: theme.colors.surfaceElevated,
                            borderColor: 'rgba(245, 158, 11, 0.4)',
                          },
                        ]}
                      >
                        <View style={{ flex: 1 }}>
                          <Text
                            style={[styles.pendingSaleTitle, { color: theme.colors.text }]}
                            numberOfLines={1}
                          >
                            {body.Name || 'Member'} • ₹{amount.toLocaleString('en-IN')}
                          </Text>
                          <Text
                            style={[styles.pendingSaleSub, { color: theme.colors.textMuted }]}
                            numberOfLines={1}
                          >
                            {body.PlanPeriod || 'Renewal'} • {body.paymentMode || 'CASH'}
                          </Text>
                        </View>
                        <Badge label={badge.label} type={badge.type} size="sm" />
                      </TouchableOpacity>
                    );
                  })}
                </View>
              )}
            </View>
          )}

          {/* TAB 4: PENDING BALANCES */}
          {activeTab === 'pending' && !isStaff && <PendingBalancesTab />}

          {/* TAB 5: SUPPLEMENT POS */}
          {activeTab === 'supplement' && !supplementsForbidden && (
            <View
              style={[
                styles.card,
                { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
              ]}
            >
              <Text style={[styles.cardTitle, { color: theme.colors.text }]}>Supplement POS</Text>
              <Text style={[styles.cardSubtitle, { color: theme.colors.textDim }]}>
                Sell protein supplements and products
              </Text>

              <SettingsNeeded
                testID="supplement-settings-error"
                message={pricingLoaded ? settingsBlockText(gymSettings, settingsFromCache) : ''}
                onRetry={loadSharedBillingConfig}
              />

              {showingCache && (
                <Text
                  testID="supplement-cached-note"
                  style={{ color: theme.colors.textDim, fontSize: 12, marginBottom: 8 }}
                >
                  Offline - showing saved list
                </Text>
              )}

              <View style={styles.twoCol}>
                <View ref={registerField('customerName')} collapsable={false} style={{ flex: 1, marginRight: 8 }}>
                  <Input
                    testID="supplement-customer-name-input"
                    label="Customer Name"
                    placeholder="Buyer's name"
                    value={supplementForm.customerName}
                    onChangeText={(t) => {
                      setSupplementForm((p) => ({ ...p, customerName: t.slice(0, 50) }));
                      setSaleErrors((e) => (e.customerName ? { ...e, customerName: undefined } : e));
                    }}
                    error={saleErrors.customerName}
                    errorTestID="error-customer-name"
                    required
                  />
                </View>
                <View ref={registerField('customerWhatsapp')} collapsable={false} style={{ flex: 1 }}>
                  <Input
                    testID="supplement-whatsapp-input"
                    label="WhatsApp Number"
                    placeholder="10-digit number"
                    keyboardType="phone-pad"
                    value={supplementForm.customerWhatsapp}
                    onChangeText={(t) => {
                      setSupplementForm((p) => ({ ...p, customerWhatsapp: t.slice(0, 10) }));
                      setSaleErrors((e) =>
                        e.customerWhatsapp ? { ...e, customerWhatsapp: undefined } : e
                      );
                    }}
                    error={saleErrors.customerWhatsapp}
                    errorTestID="error-customer-whatsapp"
                  />
                </View>
              </View>

              {/* Searchable Product Picker */}
              <View ref={registerField('product')} collapsable={false}>
                <Input
                  testID="supplement-search-input"
                  label="Search & Select Product"
                  placeholder="Search by product, brand, flavour, weight..."
                  value={supplementSearch}
                  onChangeText={setSupplementSearch}
                  leftIcon={<Ionicons name="search" size={18} color={theme.colors.textDim} />}
                  rightIcon={
                    supplementSearch ? (
                      <TouchableOpacity onPress={() => setSupplementSearch('')}>
                        <Ionicons name="close-circle" size={18} color={theme.colors.textDim} />
                      </TouchableOpacity>
                    ) : null
                  }
                />
              </View>

              {supplements.length === 0 && (
                <Text style={{ color: theme.colors.textDim, fontSize: 13, marginBottom: 8 }}>
                  No products available. Open this screen once while online to save the product list
                  for offline sales.
                </Text>
              )}

              {!!saleErrors.product && (
                <Text
                  testID="error-product"
                  style={{ color: colors.danger, fontSize: 12, marginBottom: 8 }}
                >
                  {saleErrors.product}
                </Text>
              )}

              {filteredSupplements.length > 0 && (
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  style={styles.productScroll}
                >
                  {filteredSupplements.map((item) => {
                    const inCart = cartItems.find((c) => c.id === item.id);
                    const pendingSold = pendingStockDeductions[item.id] || 0;
                    const effectiveQty = Math.max(0, (item.Quantity || 0) - pendingSold);
                    const sellingPrice = getProductPrice(item);
                    const mrp = parseFloat(item.MRPPrice) || 0;
                    return (
                      <TouchableOpacity
                        key={item.id}
                        testID={`supplement-product-${item.id}`}
                        onPress={() => addCartItem(item)}
                        onLongPress={() => setHighlightedProduct(item)}
                        style={[
                          styles.productCard,
                          {
                            backgroundColor: inCart
                              ? colors.primaryMuted
                              : theme.colors.surfaceElevated,
                            borderColor: inCart ? colors.primary : theme.colors.border,
                          },
                        ]}
                      >
                        <View style={styles.productCardTop}>
                          <Text
                            style={[styles.productBrand, { color: theme.colors.textDim, flex: 1 }]}
                            numberOfLines={1}
                          >
                            {item.Brand}
                          </Text>
                          {inCart && (
                            <View style={styles.cartQtyPill}>
                              <Text style={styles.cartQtyPillText}>×{inCart.quantity}</Text>
                            </View>
                          )}
                          <TouchableOpacity
                            testID={`supplement-product-details-btn-${item.id}`}
                            onPress={() => setHighlightedProduct(item)}
                            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                            style={{ padding: 2, marginLeft: 4 }}
                            accessibilityLabel="View product details"
                          >
                            <Ionicons
                              name="information-circle-outline"
                              size={16}
                              color={theme.colors.textDim}
                            />
                          </TouchableOpacity>
                        </View>
                        <Text
                          style={[styles.productName, { color: theme.colors.text }]}
                          numberOfLines={1}
                        >
                          {item.ProductName}
                        </Text>
                        <Text style={[styles.productMeta, { color: theme.colors.textDim }]} numberOfLines={1}>
                          {[item.Flavour, formatWeight(item.Weight)].filter(Boolean).join(' • ') ||
                            'Supplement'}
                        </Text>
                        <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 6, marginTop: 4 }}>
                          <Text style={[styles.productPrice, { color: colors.primary }]}>
                            ₹{sellingPrice.toLocaleString('en-IN')}
                          </Text>
                          {mrp > sellingPrice && (
                            <Text style={[styles.mrpStrike, { color: theme.colors.textDim }]}>
                              ₹{mrp.toLocaleString('en-IN')}
                            </Text>
                          )}
                        </View>
                        <Text
                          style={[
                            styles.stockText,
                            { color: effectiveQty < 5 ? colors.danger : colors.success },
                          ]}
                        >
                          Stock: {effectiveQty}
                          {pendingSold > 0 ? ` (-${pendingSold} pending)` : ''}
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </ScrollView>
              )}

              {/* Multi-item Cart */}
              {cartItems.length > 0 && (
                <View
                  testID="supplement-cart"
                  style={[
                    styles.cartBox,
                    {
                      backgroundColor: theme.colors.surfaceElevated,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <View style={styles.cartHeader}>
                    <Text style={[styles.summaryHeading, { color: theme.colors.text, marginBottom: 0 }]}>
                      CART ({supplementTotalItems} ITEMS)
                    </Text>
                    <TouchableOpacity
                      testID="supplement-clear-cart-btn"
                      onPress={() => {
                        setCartItems([]);
                        setHighlightedProduct(null);
                      }}
                    >
                      <Text style={{ color: colors.danger, fontSize: 12, fontWeight: '600' }}>
                        Clear All
                      </Text>
                    </TouchableOpacity>
                  </View>

                  {cartItems.map((item) => (
                    <View
                      key={item.id}
                      testID={`supplement-cart-item-${item.id}`}
                      style={[
                        styles.cartRow,
                        {
                          backgroundColor: theme.colors.surface,
                          borderColor:
                            highlightedProduct?.id === item.id
                              ? colors.primary
                              : theme.colors.border,
                        },
                      ]}
                    >
                      <TouchableOpacity
                        style={{ flex: 1, marginRight: 8 }}
                        onPress={() =>
                          setHighlightedProduct(
                            supplements.find((p) => p.id === item.id) || item
                          )
                        }
                      >
                        <Text
                          style={[styles.cartItemName, { color: theme.colors.text }]}
                          numberOfLines={1}
                        >
                          {item.productName}
                        </Text>
                        <Text style={[styles.cartItemSub, { color: theme.colors.textDim }]} numberOfLines={1}>
                          {[item.brand, item.flavour, formatWeight(item.weight)]
                            .filter(Boolean)
                            .join(' • ')}{' '}
                          • ₹{item.price.toLocaleString('en-IN')} × {item.quantity}
                        </Text>
                      </TouchableOpacity>

                      <View style={styles.stepperRow}>
                        <TouchableOpacity
                          testID={`supplement-cart-dec-${item.id}`}
                          onPress={() => updateCartQuantity(item.id, item.quantity - 1)}
                          style={[
                            styles.stepperBtn,
                            { backgroundColor: theme.colors.surfaceElevated },
                          ]}
                        >
                          <Text style={[styles.stepperBtnText, { color: theme.colors.text }]}>
                            −
                          </Text>
                        </TouchableOpacity>
                        <Text
                          testID={`supplement-cart-qty-${item.id}`}
                          style={[styles.stepperQty, { color: theme.colors.text }]}
                        >
                          {item.quantity}
                        </Text>
                        <TouchableOpacity
                          testID={`supplement-cart-inc-${item.id}`}
                          onPress={() => updateCartQuantity(item.id, item.quantity + 1)}
                          style={[
                            styles.stepperBtn,
                            { backgroundColor: theme.colors.surfaceElevated },
                          ]}
                        >
                          <Text style={[styles.stepperBtnText, { color: theme.colors.text }]}>
                            +
                          </Text>
                        </TouchableOpacity>
                        <Text style={[styles.cartLineTotal, { color: colors.primary }]}>
                          ₹{(item.price * item.quantity).toLocaleString('en-IN')}
                        </Text>
                        <TouchableOpacity
                          testID={`supplement-cart-remove-${item.id}`}
                          onPress={() => removeCartItem(item.id)}
                          style={{ padding: 4 }}
                        >
                          <Ionicons name="close" size={16} color={colors.danger} />
                        </TouchableOpacity>
                      </View>
                    </View>
                  ))}
                </View>
              )}

              {/* Product Details Panel */}
              {specProduct && (
                <View
                  testID="supplement-product-details"
                  style={[
                    styles.summaryBox,
                    {
                      backgroundColor: theme.colors.surfaceElevated,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <View style={[styles.cartHeader, { marginBottom: 8 }]}>
                    <Text style={[styles.summaryHeading, { color: theme.colors.text, marginBottom: 0 }]}>
                      PRODUCT DETAILS
                    </Text>
                    <TouchableOpacity
                      testID="supplement-product-details-close"
                      onPress={() => setHighlightedProduct(null)}
                      hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                    >
                      <Ionicons name="close" size={18} color={theme.colors.textDim} />
                    </TouchableOpacity>
                  </View>
                  {specProduct.imageUrl ? (
                    <Image
                      testID="supplement-product-details-image"
                      source={{ uri: specProduct.imageUrl }}
                      style={{
                        width: 114,
                        height: 146,
                        borderRadius: 12,
                        alignSelf: 'center',
                        marginBottom: 12,
                      }}
                      resizeMode="cover"
                    />
                  ) : null}
                  {[
                    { label: 'Product', value: specProduct.ProductName },
                    { label: 'Brand', value: specProduct.Brand },
                    { label: 'Flavour', value: specProduct.Flavour || '—' },
                    { label: 'Weight', value: formatWeight(specProduct.Weight) || '—' },
                    {
                      label: 'MRP',
                      value: specProduct.MRPPrice
                        ? `₹${parseFloat(specProduct.MRPPrice).toLocaleString('en-IN')}`
                        : '—',
                    },
                    {
                      label: 'Selling Price',
                      value: `₹${getProductPrice(specProduct).toLocaleString('en-IN')}`,
                      highlight: true,
                    },
                  ].map((row) => (
                    <View key={row.label} style={styles.detailRow}>
                      <Text style={{ color: theme.colors.textDim, fontSize: 12 }}>{row.label}</Text>
                      <Text
                        style={{
                          color: row.highlight ? colors.primary : theme.colors.text,
                          fontSize: 13,
                          fontWeight: '600',
                        }}
                      >
                        {row.value}
                      </Text>
                    </View>
                  ))}
                </View>
              )}

              {/* Supplement Bill Summary & Payment */}
              <View
                style={[
                  styles.summaryBox,
                  {
                    backgroundColor: theme.colors.surfaceElevated,
                    borderColor: theme.colors.border,
                  },
                ]}
              >
                <Text style={[styles.summaryHeading, { color: theme.colors.text }]}>BILL SUMMARY</Text>

                {cartItems.length === 0 ? (
                  <Text style={{ color: theme.colors.textDim, fontSize: 13, marginBottom: 8 }}>
                    No items added
                  </Text>
                ) : (
                  cartItems.map((item) => (
                    <View key={item.id} style={styles.summaryLineRow}>
                      <Text
                        style={[styles.summaryLineLabel, { color: theme.colors.textMuted }]}
                        numberOfLines={1}
                      >
                        {item.productName} × {item.quantity}
                      </Text>
                      <Text style={[styles.summaryLineValue, { color: theme.colors.text }]}>
                        ₹{(item.price * item.quantity).toLocaleString('en-IN')}
                      </Text>
                    </View>
                  ))
                )}

                <View style={styles.summaryLineRow}>
                  <Text style={[styles.summaryLineLabel, { color: theme.colors.textMuted }]}>
                    Subtotal
                  </Text>
                  <Text
                    testID="supplement-subtotal"
                    style={[styles.summaryLineValue, { color: theme.colors.text }]}
                  >
                    ₹{supplementSubtotal.toLocaleString('en-IN')}
                  </Text>
                </View>

                <View ref={registerField('additional')} collapsable={false}>
                  <Input
                    testID="supplement-additional-input"
                    label="Additional amount (₹)"
                    keyboardType="numeric"
                    placeholder="0"
                    value={additionalAmount}
                    onChangeText={setAdditionalAmount}
                    error={saleErrors.additional}
                  />
                </View>

                <Input
                  testID="supplement-discount-input"
                  label="Discount (₹)"
                  keyboardType="numeric"
                  placeholder="0"
                  value={discount}
                  onChangeText={setDiscount}
                />

                <View style={[styles.totalRow, { borderTopColor: theme.colors.border }]}>
                  <Text style={[styles.totalLabel, { color: theme.colors.text }]}>Total Payable</Text>
                  <Text
                    testID="supplement-total-payable"
                    style={[styles.totalValue, { color: colors.primary }]}
                  >
                    ₹{supplementTotal.toLocaleString('en-IN')}
                  </Text>
                </View>

                <View style={[styles.twoCol, { marginTop: 12 }]}>
                  <SelectField
                    testID="supplement-payment-status-select"
                    label="Payment Status"
                    value={supplementForm.paymentStatus}
                    options={SUPPLEMENT_STATUS_OPTIONS}
                    onChange={(v) => setSupplementForm((p) => ({ ...p, paymentStatus: v }))}
                    containerStyle={{ flex: 1, marginRight: 8 }}
                  />
                  <View ref={registerField('paidAmount')} collapsable={false} style={{ flex: 1 }}>
                    <Input
                      testID="supplement-paid-amount-input"
                      label="Paid Amount (₹)"
                      keyboardType="numeric"
                      editable={supplementForm.paymentStatus === 'PARTIAL'}
                      value={supplementForm.paidAmount}
                      onChangeText={(t) => {
                        setSupplementForm((p) => ({ ...p, paidAmount: t }));
                        setSaleErrors((e) => (e.paidAmount ? { ...e, paidAmount: undefined } : e));
                      }}
                      error={saleErrors.paidAmount}
                      errorTestID="error-supplement-paid"
                    />
                  </View>
                </View>

                <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>Payment Mode</Text>
                <View testID="supplement-payment-mode" style={[styles.modePillRow, { marginBottom: 14 }]}>
                  {PAYMENT_MODES.map((mode) => {
                    const active = supplementForm.paymentMode === mode;
                    return (
                      <TouchableOpacity
                        key={mode}
                        testID={`supplement-payment-mode-${mode}`}
                        onPress={() => setSupplementForm((p) => ({ ...p, paymentMode: mode }))}
                        style={[
                          styles.modePill,
                          {
                            backgroundColor: active ? colors.primary : theme.colors.surface,
                            borderColor: active ? colors.primary : theme.colors.border,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            styles.modePillText,
                            {
                              color: active ? '#fff' : theme.colors.text,
                              fontWeight: active ? '700' : '500',
                            },
                          ]}
                        >
                          {mode}
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>

                <Input
                  testID="supplement-remarks-input"
                  label="Remarks"
                  placeholder="Optional"
                  value={supplementForm.remarks}
                  onChangeText={(t) =>
                    setSupplementForm((p) => ({ ...p, remarks: t.slice(0, 200) }))
                  }
                  containerStyle={{ marginBottom: 8 }}
                />

                {supplementPendingBalance > 0 && supplementForm.paymentStatus !== 'PAID' && (
                  <Text
                    testID="supplement-pending-balance"
                    style={[styles.pendingNotice, { color: colors.danger }]}
                  >
                    Pending Balance: ₹{supplementPendingBalance.toLocaleString('en-IN')}
                  </Text>
                )}

                {supplementForm.paymentStatus === 'PAID' && supplementTotal > 0 && (
                  <Text
                    testID="supplement-fully-paid"
                    style={[styles.pendingNotice, { color: colors.success }]}
                  >
                    ✓ Fully Paid: ₹{supplementTotal.toLocaleString('en-IN')}
                  </Text>
                )}
              </View>

              {proteinTerms.length > 0 && (
                <View
                  testID="supplement-terms-list"
                  style={[
                    styles.termsBox,
                    {
                      backgroundColor: theme.colors.surfaceElevated,
                      borderColor: theme.colors.border,
                    },
                  ]}
                >
                  <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>
                    Terms & Conditions
                  </Text>
                  {proteinTerms.map((term, idx) => (
                    <Text key={term.id || idx} style={[styles.termItem, { color: theme.colors.textMuted }]}>
                      • {term.text}
                    </Text>
                  ))}
                </View>
              )}

              <Button
                testID="supplement-submit-btn"
                title="Confirm"
                loading={submitting}
                disabled={cartItems.length === 0}
                onPress={handleSubmitSupplementSale}
                style={{ marginTop: 8 }}
              />

              {pendingSupplementSales.length > 0 && (
                <View style={{ marginTop: 18 }}>
                  <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>
                    Queued Supplement Sales
                  </Text>
                  {pendingSupplementSales.map((sale) => {
                    const body = sale.parsedBody || {};
                    const badge = getQueuedBadgeProps(sale.status);
                    const totalQty = (body.items || []).reduce(
                      (s, it) => s + (Number(it.quantity) || 0),
                      0
                    );
                    return (
                      <TouchableOpacity
                        key={sale.id}
                        activeOpacity={0.8}
                        onPress={() => navigation?.navigate?.('SyncStatus')}
                        style={[
                          styles.pendingSaleRow,
                          {
                            backgroundColor: theme.colors.surfaceElevated,
                            borderColor: 'rgba(245, 158, 11, 0.4)',
                          },
                        ]}
                      >
                        <View style={{ flex: 1 }}>
                          <Text
                            style={[styles.pendingSaleTitle, { color: theme.colors.text }]}
                            numberOfLines={1}
                          >
                            {body.customerName || 'Customer'} • ₹{body.total || 0}
                          </Text>
                          <Text
                            style={[styles.pendingSaleSub, { color: theme.colors.textMuted }]}
                            numberOfLines={1}
                          >
                            {body.items?.[0]?.description || 'Supplement sale'} (x{totalQty || 1})
                          </Text>
                        </View>
                        <Badge label={badge.label} type={badge.type} size="sm" />
                      </TouchableOpacity>
                    );
                  })}
                </View>
              )}
            </View>
          )}
        </ScrollView>
      </KeyboardAvoidingView>

      {/* Duplicate Check Modal for Admission */}
      <Modal
        visible={showDuplicateModal}
        onClose={() => setShowDuplicateModal(false)}
        title="Potential Duplicate Members"
        subtitle="Existing members with matching details were found."
        isDirty={false}
      >
        <View style={{ gap: 10 }}>
          {duplicates.map((member, idx) => (
            <View
              key={member.id || idx}
              testID={`admission-duplicate-card-${idx}`}
              style={[
                styles.dupCard,
                {
                  backgroundColor: theme.colors.surfaceElevated,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <View style={styles.dupCardTop}>
                <View style={{ flex: 1 }}>
                  <Text style={[styles.dupName, { color: theme.colors.text }]}>{member.Name}</Text>
                  <Text style={{ color: theme.colors.textDim, fontSize: 12 }}>
                    ID: {member.MembershipReceiptnumber ?? '-'}
                  </Text>
                </View>
                {member.computed_status ? (
                  <Badge
                    label={member.computed_status}
                    type={member.computed_status === 'Active' ? 'success' : 'danger'}
                    size="sm"
                  />
                ) : null}
              </View>
              {(member.Mobile || member.Whatsapp || member.DateOfJoining) && (
                <Text style={{ color: theme.colors.textMuted, fontSize: 12, marginTop: 6 }}>
                  {[
                    member.Mobile ? `Ph: ${member.Mobile}` : null,
                    member.Whatsapp ? `WA: ${member.Whatsapp}` : null,
                    member.DateOfJoining ? `Joined: ${member.DateOfJoining}` : null,
                  ]
                    .filter(Boolean)
                    .join(' • ')}
                </Text>
              )}
            </View>
          ))}

          <View style={[styles.twoCol, { marginTop: 8 }]}>
            <Button
              testID="admission-dup-cancel-btn"
              title="Cancel & Review"
              variant="secondary"
              onPress={() => setShowDuplicateModal(false)}
              style={{ flex: 1, marginRight: 8 }}
            />
            <Button
              testID="admission-dup-continue-btn"
              title="Continue Anyway"
              onPress={() => {
                setShowDuplicateModal(false);
                submitAdmission();
              }}
              style={{ flex: 1 }}
            />
          </View>
        </View>
      </Modal>

      <BillingSuccessModal
        visible={!!successModalData}
        onClose={handleCloseSuccessModal}
        invoicePayload={successModalData?.invoicePayload}
        member={successModalData?.member}
        invoiceId={successModalData?.invoiceId}
        termsPoints={successModalData?.termsPoints}
        phone={successModalData?.phone}
        templateType={successModalData?.templateType}
        memberName={successModalData?.memberName}
        amount={successModalData?.amount}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  tabBarWrapper: {
    borderBottomWidth: 1,
  },
  tabBar: {
    flexDirection: 'row',
    padding: 8,
    paddingHorizontal: 10,
  },
  tabItem: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 9,
    paddingHorizontal: 14,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: 'transparent',
    marginHorizontal: 3,
  },
  tabLabel: {
    fontSize: 13,
  },
  scrollContent: {
    padding: 16,
  },
  card: {
    borderRadius: 16,
    padding: 16,
    borderWidth: 1,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.15,
    shadowRadius: 6,
    elevation: 3,
  },
  cardHeaderRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 10,
    marginBottom: 8,
  },
  cardTitle: {
    fontSize: 18,
    fontWeight: '700',
    letterSpacing: -0.3,
  },
  cardSubtitle: {
    fontSize: 12,
    marginTop: 2,
    marginBottom: 12,
  },
  clientBadge: {
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
    alignItems: 'flex-end',
  },
  clientBadgeLabel: {
    fontSize: 9,
    fontWeight: '700',
    letterSpacing: 0.5,
  },
  clientBadgeValue: {
    fontSize: 15,
    fontWeight: '800',
  },
  countryPrefix: {
    fontSize: 13,
    fontWeight: '600',
  },
  twoCol: {
    flexDirection: 'row',
  },
  readonlyBox: {
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
    marginBottom: 14,
    justifyContent: 'center',
  },
  readonlyBoxLabel: {
    fontSize: 11,
    fontWeight: '600',
    marginBottom: 2,
  },
  readonlyBoxVal: {
    fontSize: 13,
    fontWeight: '700',
  },
  summaryBox: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 12,
    marginBottom: 14,
  },
  summaryHeading: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.7,
    marginBottom: 10,
  },
  summaryLineRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 10,
  },
  summaryLineLabel: {
    fontSize: 13,
    flex: 1,
    marginRight: 8,
  },
  summaryLineValue: {
    fontSize: 14,
    fontWeight: '700',
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 10,
  },
  totalRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    borderTopWidth: 1,
    paddingTop: 10,
  },
  totalLabel: {
    fontSize: 14,
    fontWeight: '700',
  },
  totalValue: {
    fontSize: 18,
    fontWeight: '800',
  },
  pendingNotice: {
    fontSize: 13,
    fontWeight: '700',
    textAlign: 'right',
    marginTop: 2,
  },
  paymentModeSection: {
    marginBottom: 16,
  },
  fieldLabel: {
    fontSize: 13,
    fontWeight: '600',
    marginBottom: 6,
  },
  modePillRow: {
    flexDirection: 'row',
    gap: 8,
  },
  modePill: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
  },
  modePillText: {
    fontSize: 13,
  },
  termsBox: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 12,
    marginBottom: 12,
  },
  termItem: {
    fontSize: 12,
    lineHeight: 18,
    marginBottom: 4,
  },
  termsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginBottom: 8,
  },
  termsText: {
    fontSize: 13,
    flex: 1,
  },
  searchResultsBox: {
    borderRadius: 12,
    borderWidth: 1,
    overflow: 'hidden',
    marginTop: 4,
    marginBottom: 16,
  },
  memberSearchItem: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 12,
    borderBottomWidth: 1,
  },
  searchMemberName: {
    fontSize: 14,
    fontWeight: '600',
  },
  searchMemberSub: {
    fontSize: 12,
    marginTop: 2,
  },
  selectedMemberBox: {
    marginTop: 8,
  },
  selectedHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 12,
    borderRadius: 10,
    marginBottom: 16,
  },
  selectedName: {
    fontSize: 16,
    fontWeight: '700',
  },
  selectedExpiry: {
    fontSize: 12,
    marginTop: 2,
  },
  productScroll: {
    marginBottom: 12,
  },
  productCard: {
    width: 155,
    padding: 12,
    borderRadius: 12,
    borderWidth: 1,
    marginRight: 10,
  },
  productCardTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 4,
  },
  cartQtyPill: {
    backgroundColor: colors.primary,
    borderRadius: 6,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  cartQtyPillText: {
    color: '#fff',
    fontSize: 10,
    fontWeight: '700',
  },
  productBrand: {
    fontSize: 11,
    textTransform: 'uppercase',
    fontWeight: '600',
  },
  productName: {
    fontSize: 13,
    fontWeight: '700',
    marginTop: 3,
  },
  productMeta: {
    fontSize: 11,
    marginTop: 2,
  },
  productPrice: {
    fontSize: 15,
    fontWeight: '800',
  },
  mrpStrike: {
    fontSize: 11,
    textDecorationLine: 'line-through',
  },
  stockText: {
    fontSize: 11,
    fontWeight: '600',
    marginTop: 4,
  },
  cartBox: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 12,
    marginBottom: 14,
  },
  cartHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 10,
  },
  cartRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 10,
    borderRadius: 10,
    borderWidth: 1,
    marginBottom: 8,
  },
  cartItemName: {
    fontSize: 13,
    fontWeight: '700',
  },
  cartItemSub: {
    fontSize: 11,
    marginTop: 2,
  },
  stepperRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  stepperBtn: {
    width: 26,
    height: 26,
    borderRadius: 7,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepperBtnText: {
    fontSize: 15,
    fontWeight: '700',
  },
  stepperQty: {
    minWidth: 18,
    textAlign: 'center',
    fontSize: 13,
    fontWeight: '700',
  },
  cartLineTotal: {
    minWidth: 48,
    textAlign: 'right',
    fontSize: 13,
    fontWeight: '700',
  },
  detailRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 4,
  },
  pendingSaleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 12,
    borderRadius: 10,
    borderWidth: 1,
    marginBottom: 8,
    gap: 8,
  },
  pendingSaleTitle: {
    fontSize: 13,
    fontWeight: '700',
  },
  pendingSaleSub: {
    fontSize: 11,
    marginTop: 2,
  },
  dupCard: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 12,
  },
  dupCardTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  dupName: {
    fontSize: 14,
    fontWeight: '700',
  },
});
