import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Switch,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { format } from 'date-fns';
import { useTheme } from '../../context/ThemeContext';
import { useToast } from '../../context/ToastContext';
import { useAuth } from '../../context/AuthContext';
import { useSync } from '../../context/SyncContext';
import { api } from '../../services/api';
import { loadMembersCache } from '../../services/membersCache';
import { OUTBOX_STATUS } from '../../services/outbox';
import {
  loadPricingContext,
  loadTermsFor,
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
  parseApiDate,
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
import Input from '../../components/Input';
import PhotoPicker from '../../components/PhotoPicker';
import DateField from '../../components/DateField';
import SelectField from '../../components/SelectField';
import Button from '../../components/Button';
import Badge from '../../components/Badge';
import BillingSuccessModal from '../../components/BillingSuccessModal';
import { colors } from '../../theme/colors';

const DEFAULT_PERIODS = ['Monthly', 'Quaterly', 'HalfYearly', 'Yearly', 'Daily'];
const PAYMENT_MODES = ['CASH', 'UPI', 'CARD', 'BANK'];

const EMPTY_FORM = () => ({
  Name: '',
  MembershipReceiptnumber: '',
  Gender: '',
  Age: '',
  height: '',
  weight: '',
  DateOfJoining: '',
  DateOfReJoin: format(new Date(), 'yyyy-MM-dd'),
  Billtype: '',
  Address: '',
  Whatsapp: '',
  PlanPeriod: '',
  PlanType: '',
  computed_status: '',
  MembershipExpiryDate: '',
  LastPaymentDate: '',
  NextDuedate: '',
  LastPaymentAmount: '',
  RenewalReceiptNumber: '',
  Aadhaar: '',
  Remark: '',
  Mobile: '',
  agreeTerms: false,
  admissionPrice: '0',
  extraAmount: '0',
  paymentMode: 'CASH',
  paidAmount: '',
  ptPlanType: '',
  ptAmount: '0',
});

export default function ReAdmissionTab({ navigation, registerField, scrollToFirstError }) {
  const { theme } = useTheme();
  const { showToast } = useToast();
  const { currentUser, gymId, userId } = useAuth();
  const currentUserDisplayName =
    currentUser?.fullName || currentUser?.name || currentUser?.username || null;
  const { items: outboxItems } = useSync();

  const queuedReadmissions = useMemo(
    () =>
      (outboxItems || []).filter(
        (item) => item.entity_type === 'member_readmission' && item.status !== OUTBOX_STATUS.DONE
      ),
    [outboxItems]
  );

  const getQueuedBadgeProps = (status) => {
    if (status === OUTBOX_STATUS.CONFLICT) return { label: 'Conflict', type: 'danger' };
    if (status === OUTBOX_STATUS.FAILED) return { label: 'Sync failed', type: 'danger' };
    if (status === OUTBOX_STATUS.NEEDS_REVIEW) return { label: 'Needs Review', type: 'warning' };
    return { label: 'Pending sync', type: 'warning' };
  };

  const [clientNumber, setClientNumber] = useState('');
  const [searching, setSearching] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [paidError, setPaidError] = useState('');
  const [fieldErrors, setFieldErrors] = useState({});
  const [successModalData, setSuccessModalData] = useState(null);
  const [formData, setFormData] = useState(EMPTY_FORM);
  const [photo, setPhoto] = useState(null);
  const [existingImageUrl, setExistingImageUrl] = useState(null);

  const [plans, setPlans] = useState([]);
  const [pricingMatrix, setPricingMatrix] = useState({});
  const [ptPlans, setPtPlans] = useState([]);
  const [ptPricingMatrix, setPtPricingMatrix] = useState({});
  const [enablePersonalTraining, setEnablePersonalTraining] = useState(false);
  const [applyAdmissionFee, setApplyAdmissionFee] = useState(true);
  const [isAdmissionActive, setIsAdmissionActive] = useState(false);
  const [showingSavedConfig, setShowingSavedConfig] = useState(false);
  const [memberMatrixFailed, setMemberMatrixFailed] = useState(false);
  // A lookup waits until the settings load.
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [termsPoints, setTermsPoints] = useState([]);
  // Null until the gym settings are known.
  const [gymSettings, setGymSettings] = useState(null);
  const [settingsFromCache, setSettingsFromCache] = useState(false);
  const [discountNeeded, setDiscountNeeded] = useState(false);
  const [reloadCount, setReloadCount] = useState(0);

  // Load pricing matrices, settings, and terms on mount (with billingCache offline fallback)
  useEffect(() => {
    let cancelled = false;
    const loadConfig = async () => {
      try {
        // The terms do not hold up the lookup.
        loadTermsFor('Re-Admission', { gymId })
          .then((terms) => {
            if (!cancelled) setTermsPoints(Array.isArray(terms) ? terms : []);
          })
          .catch(() => {});
        const pricingCtx = await loadPricingContext({ gymId });
        if (cancelled) return;
        const { memberMatrix, ptMatrix, settings, fromCache, memberMatrixFailed: matrixFailed } =
          pricingCtx;

        setPricingMatrix(memberMatrix || {});
        setPlans(getPlanTypes(memberMatrix));
        setPtPricingMatrix(ptMatrix || {});
        setPtPlans(getPtPlans(ptMatrix));
        setShowingSavedConfig(Boolean(fromCache));
        setMemberMatrixFailed(Boolean(matrixFailed));

        const sv = billSettings(settings);
        setGymSettings(sv);
        setSettingsFromCache(Boolean(pricingCtx.settingsFromCache));
        setDiscountNeeded(false);
        if (sv) {
          // Do not change the fee of a member that is on the form.
          setFormData((prev) =>
            prev.MembershipReceiptnumber ? prev : { ...prev, admissionPrice: String(sv.reAdmissionFee) }
          );
          if (sv.enablePersonalTraining) {
            setEnablePersonalTraining(true);
          }
        }
      } catch (_) {}
      // A failed load must not block the search.
      if (!cancelled) setSettingsLoaded(true);
    };
    loadConfig();
    return () => {
      cancelled = true;
    };
  }, [gymId, reloadCount]);

  const retrySettings = () => {
    setSettingsLoaded(false);
    setReloadCount((n) => n + 1);
  };

  // A Daily plan has no admission expiry date.
  const billBlockText = (period) =>
    settingsBlockText(
      gymSettings,
      settingsFromCache,
      period === 'Daily' ? [] : ['admissionExpiryDays']
    );

  const computeBasePrice = useCallback(
    (planType, planPeriod) => getPlanPrice(pricingMatrix, planType, planPeriod),
    [pricingMatrix]
  );

  // Recompute PT amount
  useEffect(() => {
    const amt = getPtPrice(ptPricingMatrix, formData.ptPlanType, formData.PlanPeriod);
    setFormData((prev) => ({ ...prev, ptAmount: String(amt) }));
  }, [formData.ptPlanType, formData.PlanPeriod, ptPricingMatrix]);

  // Recompute total when pricing inputs change
  useEffect(() => {
    const base = computeBasePrice(formData.PlanType, formData.PlanPeriod);
    if (plans.length === 0 && base === 0) return;
    const adm = applyAdmissionFee ? parseFloat(formData.admissionPrice) || 0 : 0;
    const pt = formData.ptPlanType ? parseFloat(formData.ptAmount) || 0 : 0;
    const total = base + adm + pt;
    setFormData((prev) => ({
      ...prev,
      LastPaymentAmount: String(total),
      paidAmount: followPaid(prev, total),
      discountInput: null,
    }));
  }, [
    formData.PlanType,
    formData.PlanPeriod,
    formData.admissionPrice,
    formData.ptPlanType,
    formData.ptAmount,
    applyAdmissionFee,
    plans.length,
    computeBasePrice,
  ]);

  // Recompute NextDuedate & MembershipExpiryDate
  useEffect(() => {
    if (!formData.PlanPeriod || !formData.DateOfReJoin) return;
    const nextDue = computeNextDueDate(
      formData.DateOfReJoin,
      formData.PlanPeriod,
      0
    );
    const admissionExpiry = computeExpiryDate(
      formData.DateOfReJoin,
      formData.PlanPeriod,
      0,
      gymSettings?.admissionExpiryDays
    );
    setFormData((prev) => ({
      ...prev,
      MembershipExpiryDate: admissionExpiry,
      NextDuedate: nextDue,
    }));
    // NextDuedate: a lookup puts the old date of the member in the form. Calculate it again.
  }, [formData.PlanPeriod, formData.DateOfReJoin, formData.NextDuedate, gymSettings?.admissionExpiryDays]);

  const fetchClientData = async () => {
    if (!settingsLoaded) return;
    // Remove the last client and their amounts, so that Confirm cannot bill them.
    setFormData((prev) => ({
      ...EMPTY_FORM(),
      paymentMode: prev.paymentMode,
      agreeTerms: prev.agreeTerms,
      admissionPrice: String(gymSettings?.reAdmissionFee || 0),
    }));
    setPhoto(null);
    setExistingImageUrl(null);
    setIsAdmissionActive(false);
    setFieldErrors({});
    setPaidError('');
    // The lookup needs the expiry days to know if the admission is still active.
    const lookupBlock = settingsBlockText(gymSettings, settingsFromCache, ['admissionExpiryDays']);
    if (lookupBlock) {
      showToast(lookupBlock, 'error');
      return;
    }
    setDiscountNeeded(false);
    const cleanNum = clientNumber.trim();
    if (!cleanNum || isNaN(Number(cleanNum))) {
      showToast('Enter a valid numeric Client ID', 'error');
      return;
    }

    setSearching(true);
    try {
      let res = await api.get(`/api/members/client/${cleanNum}`);
      if (!res.ok && res.status === 0) {
        // Offline: look the client up in the saved members list.
        const cachedMembers = await loadMembersCache({ gymId, userId });
        const hit = cachedMembers?.list?.find(
          (m) => String(m.MembershipReceiptnumber) === cleanNum
        );
        if (hit) {
          res = { ok: true, status: 200, data: hit, error: null };
        }
      }
      if (!res.ok) {
        if (res.status === 404) {
          setFormData({
            ...EMPTY_FORM(),
            admissionPrice: String(gymSettings?.reAdmissionFee || 0),
          });
          setIsAdmissionActive(false);
          setFieldErrors({});
          showToast('Client not found', 'error');
          return;
        }
        showToast(api.extractErrorMessage(res.data, 'Failed to fetch client'), 'error');
        return;
      }

      const data = res.data;
      setFieldErrors({});
      let admissionActive = false;
      let computedAdmissionPrice = gymSettings.reAdmissionFee;
      const joinDate = parseApiDate(data.DateOfJoining);
      if (joinDate) {
        const daysSinceJoining = Math.floor((new Date() - joinDate) / (1000 * 60 * 60 * 24));
        if (daysSinceJoining <= gymSettings.admissionExpiryDays) {
          // The discount has no effect on an admission fee of 0.
          const discountBlock = settingsBlockText(
            gymSettings,
            settingsFromCache,
            gymSettings.admissionFee > 0 ? ['readmissionDiscount'] : []
          );
          if (discountBlock) {
            setDiscountNeeded(true);
            showToast(discountBlock, 'error');
            return;
          }
          admissionActive = true;
          computedAdmissionPrice = Math.max(
            0,
            Math.round(gymSettings.admissionFee * (1 - gymSettings.readmissionDiscount / 100))
          );
        }
      }

      setPhoto(null);
      setExistingImageUrl(data.imageUrl || null);
      showToast('Client found', 'success');
      setIsAdmissionActive(admissionActive);
      setFormData((prev) => {
        const next = {
          ...prev,
          ...data,
          discountInput: null,
          paidTouched: false,
          MembershipReceiptnumber: String(data.MembershipReceiptnumber || cleanNum),
          Age: data.Age != null ? String(data.Age) : '',
          height: data.height != null ? String(data.height) : '',
          weight: data.weight != null ? String(data.weight) : '',
          RenewalReceiptNumber: data.RenewalReceiptNumber != null ? String(data.RenewalReceiptNumber) : '',
          DateOfReJoin: format(new Date(), 'yyyy-MM-dd'),
          admissionPrice: String(computedAdmissionPrice),
          paymentMode: prev.paymentMode || 'CASH',
          agreeTerms: prev.agreeTerms,
        };
        // Calculate the total again. The old payment of the member is not a discount.
        const base = computeBasePrice(next.PlanType, next.PlanPeriod);
        const pt = next.ptPlanType
          ? getPtPrice(ptPricingMatrix, next.ptPlanType, next.PlanPeriod)
          : 0;
        const fee = applyAdmissionFee ? computedAdmissionPrice || 0 : 0;
        const total = plans.length === 0 && base === 0 ? '' : String(roundMoney(base + fee + pt));
        return { ...next, ptAmount: String(pt), LastPaymentAmount: total, paidAmount: total };
      });
    } catch (_) {
      showToast('Network error while searching client', 'error');
    } finally {
      setSearching(false);
    }
  };

  const resetForm = useCallback(() => {
    setClientNumber('');
    setPhoto(null);
    setExistingImageUrl(null);
    setIsAdmissionActive(false);
    setFieldErrors({});
    setFormData({
      ...EMPTY_FORM(),
      admissionPrice: String(gymSettings?.reAdmissionFee || 0),
    });
  }, [gymSettings?.reAdmissionFee]);

  const handlePlanChange = (plan) => {
    const nextPeriods = getPlanPeriods(pricingMatrix, plan);
    setFormData((p) => ({
      ...p,
      PlanType: plan,
      PlanPeriod:
        nextPeriods.length === 0 || nextPeriods.includes(p.PlanPeriod) ? p.PlanPeriod : '',
    }));
    setFieldErrors((e) =>
      e.PlanType || e.PlanPeriod ? { ...e, PlanType: undefined, PlanPeriod: undefined } : e
    );
  };

  const handleSubmit = async () => {
    const blockText = settingsLoaded ? billBlockText(formData.PlanPeriod) : SETTINGS_LOADING_TEXT;
    if (blockText) {
      showToast(blockText, 'error');
      return;
    }

    const showFirstError = (errs) => {
      if (scrollToFirstError) {
        scrollToFirstError(errs, (_key, message) => {
          showToast(message, 'error');
        });
      } else {
        showToast(Object.values(errs)[0], 'error');
      }
    };

    if (!formData.Name || !formData.MembershipReceiptnumber) {
      showFirstError({ clientNumber: 'Search and select a valid Client ID first' });
      return;
    }

    const receiptNum = parseInt(formData.MembershipReceiptnumber, 10);
    if (isNaN(receiptNum)) {
      showFirstError({ clientNumber: 'Invalid Client ID' });
      return;
    }

    const errs = {};
    // Validate empty plan list even before the user selects a plan or duration.
    const priceErr =
      (formData.PlanType && formData.PlanPeriod) || getPlanTypes(pricingMatrix).length === 0
        ? planPriceError(pricingMatrix, formData.PlanType, formData.PlanPeriod, memberMatrixFailed)
        : null;
    if (priceErr) {
      errs[priceErr.field] = priceErr.message;
    } else if (!formData.PlanType) {
      errs.PlanType = 'Please select a Plan and Duration';
    } else if (!formData.PlanPeriod) {
      errs.PlanPeriod = 'Please select a Plan and Duration';
    }
    if (!formData.DateOfReJoin) {
      errs.DateOfReJoin = 'Please select a Re-Join Date';
    }

    const totalNum = parseFloat(formData.LastPaymentAmount) || 0;
    // The field shows this error while Paid is empty.
    const paidMissing = paidMissingError(formData.paidAmount, totalNum);
    const paidNum = parseFloat(formData.paidAmount) || 0;
    if (paidMissing) {
      errs.paidMissing = paidMissing;
    } else if (paidNum < 0 || paidNum > totalNum) {
      const msg =
        paidNum < 0
          ? 'Paid amount cannot be negative'
          : `Paid amount cannot exceed total (₹${totalNum.toLocaleString('en-IN')})`;
      setPaidError(msg);
      errs.paidAmount = msg;
    } else {
      setPaidError('');
    }

    if (!formData.agreeTerms) {
      errs.agreeTerms = 'Please agree to the terms and conditions';
    }

    if (Object.keys(errs).length > 0) {
      setFieldErrors(errs);
      showFirstError(errs);
      return;
    }
    setFieldErrors({});
    const ageNum = formData.Age ? parseInt(formData.Age, 10) : NaN;
    const heightNum = formData.height ? parseFloat(formData.height) : NaN;
    const weightNum = formData.weight ? parseInt(formData.weight, 10) : NaN;
    const renewalReceiptNum = formData.RenewalReceiptNumber
      ? parseInt(formData.RenewalReceiptNumber, 10)
      : NaN;

    setSubmitting(true);
    try {
      const hasMatrixPrice = Boolean(
        formData.PlanType &&
          formData.PlanPeriod &&
          pricingMatrix?.[formData.PlanType]?.[formData.PlanPeriod]
      );
      const listPriceNum = hasMatrixPrice
        ? computeBasePrice(formData.PlanType, formData.PlanPeriod)
        : 0;
      const payload = {
        Name: String(formData.Name).trim(),
        MembershipReceiptnumber: receiptNum,
        Gender: formData.Gender || null,
        Age: !isNaN(ageNum) ? ageNum : null,
        height: !isNaN(heightNum) ? heightNum : null,
        weight: !isNaN(weightNum) ? weightNum : null,
        DateOfJoining: formData.DateOfJoining || null,
        DateOfReJoin: formData.DateOfReJoin || null,
        Billtype: 'Re-Admission',
        Address: formData.Address || null,
        Whatsapp: formData.Whatsapp ? String(formData.Whatsapp) : null,
        Mobile: formData.Mobile ? String(formData.Mobile) : null,
        PlanType: String(formData.PlanType),
        PlanPeriod: String(formData.PlanPeriod),
        MembershipExpiryDate: formData.MembershipExpiryDate || null,
        LastPaymentDate: formData.DateOfReJoin || null,
        NextDuedate: formData.NextDuedate || null,
        LastPaymentAmount: totalNum,
        paidAmount: paidNum,
        paymentMode: formData.paymentMode || 'CASH',
        admissionPrice: applyAdmissionFee ? parseFloat(formData.admissionPrice) || 0 : 0,
        extraAmount: 0,
        RenewalReceiptNumber: !isNaN(renewalReceiptNum) ? renewalReceiptNum : null,
        Remark: formData.Remark ? String(formData.Remark).trim() || null : null,
        agreeTerms: !!formData.agreeTerms,
        ptPlanType: formData.ptPlanType || null,
        ptPlanPeriod: formData.ptPlanType ? String(formData.PlanPeriod) : null,
        ptAmount: formData.ptPlanType ? parseFloat(formData.ptAmount) || 0 : 0,
        ...(hasMatrixPrice ? { planListPrice: listPriceNum } : {}),
      };

      const res = await api.postWithPhoto('/api/members/re-admission', payload, photo, {
        label: `Re-admission – ${payload.Name}`,
        entityType: 'member_readmission',
        memberName: payload.Name,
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
          resetForm();
        } else {
          if (res.photoQueued) {
            showToast('Photo will upload when online.', 'info');
          } else if (res.photoError) {
            showToast(
              'Bill saved, but the photo was not uploaded. Add it on the member page.',
              'error'
            );
          }
          const admFee = applyAdmissionFee ? parseFloat(formData.admissionPrice) || 0 : 0;
          const ptAmt = formData.ptPlanType ? parseFloat(formData.ptAmount) || 0 : 0;
          const { items, subTotal, discount: invoiceDiscount } = buildMembershipInvoiceItems({
            planType: formData.PlanType,
            planPeriod: formData.PlanPeriod,
            planListPrice: listPriceNum,
            admissionFee: admFee,
            isReAdmission: true,
            extraAmount: 0,
            ptPlanType: formData.ptPlanType,
            ptPlanPeriod: formData.ptPlanType ? String(formData.PlanPeriod) : '',
            ptAmount: ptAmt,
            total: totalNum,
          });
          if (items.length === 0 && totalNum > 0) {
            items.push({
              description: formData.PlanPeriod
                ? `${formData.PlanType || 'Re-Admission'} - ${formData.PlanPeriod}`
                : formData.PlanType || 'Re-Admission Fees',
              quantity: 1,
              rate: totalNum,
              amount: totalNum,
            });
          }
          const status = paidNum >= totalNum ? 'PAID' : paidNum > 0 ? 'PARTIAL' : 'PENDING';
          const mergedMember = { ...formData, ...(res.data || {}) };
          const resolvedClientNo = mergedMember.MembershipReceiptnumber ?? receiptNum;
          setSuccessModalData({
            invoicePayload: {
              memberId: res.data?.id || mergedMember.id || null,
              invoiceId: res.data?.invoiceId || res.data?.latestInvoiceId || res.data?.invoice?.id || null,
              createdBy:
                res.data?.latestInvoiceCreatedBy ||
                res.data?.createdBy ||
                res.data?.invoice?.createdBy ||
                currentUserDisplayName,
              createdInvoiceId: res.data?.createdInvoiceId,
              ...replyGst(res.data),
              customerName: payload.Name,
              customerWhatsapp: payload.Whatsapp || mergedMember.Whatsapp || null,
              customerPhone: payload.Mobile || mergedMember.Mobile || null,
              customerAddress: payload.Address || mergedMember.Address || null,
              gender: payload.Gender || mergedMember.Gender || null,
              age: payload.Age ?? mergedMember.Age ?? null,
              Aadhaar: mergedMember.Aadhaar || null,
              clientNumber: resolvedClientNo,
              receiptNumber:
                payload.RenewalReceiptNumber ?? resolvedClientNo ?? '',
              invoiceDate: payload.DateOfReJoin,
              subTotal,
              tax: 0,
              discount: invoiceDiscount,
              total: totalNum,
              paidAmount: paidNum,
              balance: Math.max(0, totalNum - paidNum),
              billType: 'Re-Admission',
              planType: payload.PlanType,
              planPeriod: payload.PlanPeriod,
              dateOfJoining: payload.DateOfJoining || mergedMember.DateOfJoining || null,
              dateOfReJoin: payload.DateOfReJoin,
              expiryDate:
                payload.MembershipExpiryDate || mergedMember.admission_expiry_date || '',
              nextDueDate: payload.NextDuedate,
              ptPlanType: formData.ptPlanType || null,
              ptPlanPeriod: formData.ptPlanType ? String(formData.PlanPeriod) : null,
              hasImage: Boolean(photo || existingImageUrl || mergedMember.hasImage),
              localPhotoUri: photo?.uri || null,
              paymentMode: payload.paymentMode,
              status,
              items,
            },
            member: mergedMember,
            invoiceId: res.data?.invoiceId || res.data?.latestInvoiceId || res.data?.invoice?.id || null,
            phone:
              payload.Whatsapp ||
              payload.Mobile ||
              mergedMember.Whatsapp ||
              mergedMember.Mobile ||
              '',
            memberName: payload.Name,
            amount: totalNum,
          });
        }
      } else {
        showToast(
          api.extractErrorMessage(res.data, 'Failed to save re-admission'),
          'error'
        );
      }
    } catch (_) {
      showToast('Network error while saving re-admission', 'error');
    } finally {
      setSubmitting(false);
    }
  };

  const matrixPeriods = getPlanPeriods(pricingMatrix, formData.PlanType);
  const durationOptions =
    matrixPeriods.length > 0
      ? matrixPeriods
      : DEFAULT_PERIODS;

  const basePrice = computeBasePrice(formData.PlanType, formData.PlanPeriod);
  const totalPayable = parseFloat(formData.LastPaymentAmount) || 0;
  const paidEmpty = formData.paidAmount === '';
  const paidNum = parseFloat(formData.paidAmount) || 0;
  const pendingAmt = paidEmpty ? 0 : Math.max(0, totalPayable - paidNum);
  const ptAmtNum = formData.ptPlanType ? parseFloat(formData.ptAmount) || 0 : 0;
  const sumBefore = roundMoney(
    basePrice + (applyAdmissionFee ? parseFloat(formData.admissionPrice) || 0 : 0) + ptAmtNum
  );
  const discountNum = getFormDiscount(sumBefore, formData.LastPaymentAmount, basePrice > 0);

  return (
    <View style={[styles.card, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder }]}>
      <View style={styles.cardHeaderRow}>
        <View style={{ flex: 1 }}>
          <Text style={[styles.cardTitle, { color: theme.colors.text }]}>Member Re-Admission</Text>
          <Text style={[styles.cardSubtitle, { color: theme.colors.textDim }]}>
            Look up an existing client by ID and process re-admission billing
          </Text>
        </View>
        <View
          testID="readmission-client-no"
          style={[styles.clientBadge, { backgroundColor: theme.colors.surfaceElevated, borderColor: theme.colors.border }]}
        >
          <Text style={[styles.clientBadgeLabel, { color: theme.colors.textDim }]}>CLIENT NO</Text>
          <Text style={[styles.clientBadgeValue, { color: colors.primary }]}>
            {formData.MembershipReceiptnumber || '-'}
          </Text>
        </View>
      </View>

      {showingSavedConfig && (
        <Text
          testID="readmission-cached-note"
          style={{ color: theme.colors.textDim, fontSize: 12, marginBottom: 8 }}
        >
          Offline - showing saved list
        </Text>
      )}

      <SettingsNeeded
        testID="readmission-settings-error"
        message={
          !settingsLoaded
            ? ''
            : discountNeeded
              ? settingsBlockText(gymSettings, settingsFromCache, ['readmissionDiscount'])
              : billBlockText(formData.PlanPeriod) ||
                (memberMatrixFailed ? PRICES_FAILED_TEXT : '')
        }
        onRetry={retrySettings}
      />

      {/* Search by Client ID */}
      <View ref={registerField?.('clientNumber')} collapsable={false} style={styles.searchRow}>
        <View style={{ flex: 1, marginRight: 8 }}>
          <Input
            testID="readmission-client-input"
            label="Client ID (Receipt #)"
            placeholder="e.g. 101"
            keyboardType="numeric"
            value={clientNumber}
            onChangeText={(t) => {
              setClientNumber(t);
              if (!t.trim() && formData.Name) {
                setFormData({
                  ...EMPTY_FORM(),
                  admissionPrice: String(gymSettings?.reAdmissionFee || 0),
                });
                setIsAdmissionActive(false);
                setFieldErrors({});
              }
            }}
            containerStyle={{ marginBottom: 0 }}
          />
        </View>
        <Button
          testID="readmission-search-btn"
          title="Search"
          size="md"
          loading={searching}
          disabled={!settingsLoaded}
          onPress={fetchClientData}
          style={{ marginTop: 20 }}
        />
      </View>

      {formData.Name ? (
        <View
          testID="readmission-found-banner"
          style={[styles.foundBanner, { backgroundColor: `${colors.success}15`, borderColor: `${colors.success}40`, alignItems: 'center' }]}
        >
          <View style={{ marginRight: 12 }}>
            <PhotoPicker
              testID="readmission-photo-picker"
              label=""
              value={photo?.uri || existingImageUrl}
              name={formData.Name}
              onChange={setPhoto}
              onRemove={() => {
                setPhoto(null);
                setExistingImageUrl(null);
              }}
            />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={[styles.foundName, { color: theme.colors.text }]}>✓ {formData.Name}</Text>
            <Text style={[styles.foundMeta, { color: theme.colors.textMuted }]}>
              Client #{formData.MembershipReceiptnumber} • {formData.PlanType || 'N/A'} ({formData.PlanPeriod || 'N/A'}) • {formData.computed_status || 'Expired'}
            </Text>
          </View>
        </View>
      ) : null}

      {/* Missing member metrics & receipt number from web ReAdmission.jsx */}
      <View style={[styles.twoCol, { marginTop: 14 }]}>
        <Input
          testID="readmission-age-input"
          label="Age"
          placeholder="Years"
          keyboardType="numeric"
          value={formData.Age}
          onChangeText={(t) => setFormData((p) => ({ ...p, Age: t }))}
          containerStyle={{ flex: 1, marginRight: 8 }}
        />
        <Input
          testID="readmission-height-input"
          label="Height (ft)"
          placeholder="e.g. 5.7"
          keyboardType="decimal-pad"
          value={formData.height}
          onChangeText={(t) => setFormData((p) => ({ ...p, height: t }))}
          containerStyle={{ flex: 1 }}
        />
      </View>

      <View style={styles.twoCol}>
        <Input
          testID="readmission-weight-input"
          label="Weight (kg)"
          placeholder="e.g. 65"
          keyboardType="numeric"
          value={formData.weight}
          onChangeText={(t) => setFormData((p) => ({ ...p, weight: t }))}
          containerStyle={{ flex: 1, marginRight: 8 }}
        />
        <Input
          testID="readmission-receipt-input"
          label="Receipt No."
          placeholder="Ref#"
          keyboardType="numeric"
          value={formData.RenewalReceiptNumber}
          onChangeText={(t) => setFormData((p) => ({ ...p, RenewalReceiptNumber: t }))}
          containerStyle={{ flex: 1 }}
        />
      </View>

      {/* Plan & Duration selectors */}
      <View style={styles.twoCol}>
        <View ref={registerField?.('PlanType')} collapsable={false} style={{ flex: 1, marginRight: 8 }}>
          <SelectField
            testID="readmission-plan-select"
            label="Plan"
            placeholder="Select Plan"
            emptyText={
              memberMatrixFailed
                ? 'Plan prices did not load. Connect to the internet.'
                : 'No plans yet. Add a plan in Settings first.'
            }
            value={formData.PlanType}
            options={plans.map((p) => ({ label: p, value: p }))}
            onChange={handlePlanChange}
            error={fieldErrors.PlanType}
            errorTestID="error-readmission-plan"
            required
          />
        </View>
        <View ref={registerField?.('PlanPeriod')} collapsable={false} style={{ flex: 1 }}>
          <SelectField
            testID="readmission-period-select"
            label="Duration"
            placeholder="Select Duration"
            value={formData.PlanPeriod}
            options={durationOptions.map((p) => ({ label: p, value: p }))}
            onChange={(period) => {
              setFormData((p) => ({ ...p, PlanPeriod: period }));
              setFieldErrors((e) => (e.PlanPeriod ? { ...e, PlanPeriod: undefined } : e));
            }}
            error={fieldErrors.PlanPeriod}
            errorTestID="error-readmission-period"
            required
          />
        </View>
      </View>

      {enablePersonalTraining && ptPlans.length > 0 && (
        <SelectField
          testID="readmission-pt-select"
          label="Personal Training"
          placeholder="None"
          value={formData.ptPlanType}
          options={[
            { label: 'None', value: '' },
            ...ptPlans.map((pt) => ({ label: pt, value: pt })),
          ]}
          onChange={(pt) => setFormData((p) => ({ ...p, ptPlanType: pt }))}
        />
      )}

      <View ref={registerField?.('DateOfReJoin')} collapsable={false}>
        <DateField
          testID="readmission-rejoin-date"
          label="Re-Join Date"
          value={formData.DateOfReJoin}
          onChange={(d) => setFormData((p) => ({ ...p, DateOfReJoin: d }))}
          required
        />
      </View>

      <View
        testID="readmission-expiry-date"
        style={[styles.readonlyField, { backgroundColor: theme.colors.surfaceElevated, borderColor: theme.colors.border }]}
      >
        <Text style={[styles.readonlyLabel, { color: theme.colors.textDim }]}>Admission Expiry Date</Text>
        <Text style={[styles.readonlyValue, { color: theme.colors.text }]}>
          {formData.MembershipExpiryDate || (formData.PlanPeriod === 'Daily' ? 'N/A (Daily)' : '—')}
        </Text>
      </View>

      {/* Bill Summary */}
      <View style={[styles.summaryBox, { backgroundColor: theme.colors.surfaceElevated, borderColor: theme.colors.border }]}>
        <Text style={[styles.summaryHeading, { color: theme.colors.text }]}>BILL SUMMARY</Text>

        <View style={styles.summaryLineRow}>
          <Text style={[styles.summaryLineLabel, { color: theme.colors.textMuted }]}>
            Base Plan Price {formData.PlanType ? `(${formData.PlanType} - ${formData.PlanPeriod || '-'})` : ''}
          </Text>
          <Text testID="readmission-base-price" style={[styles.summaryLineValue, { color: theme.colors.text }]}>
            ₹{basePrice.toLocaleString('en-IN')}
          </Text>
        </View>

        <View style={styles.switchRow}>
          <View style={{ flex: 1 }}>
            <Text style={[styles.fieldLabel, { color: theme.colors.text, marginBottom: 0 }]}>
              Apply Admission Fee
            </Text>
            {isAdmissionActive && (
              <Text style={{ color: colors.success, fontSize: 11, fontWeight: '600', marginTop: 2 }}>
                Active: ₹{gymSettings?.admissionFee} − {gymSettings?.readmissionDiscount ?? 0}%
              </Text>
            )}
          </View>
          <Switch
            testID="readmission-apply-admission-switch"
            value={applyAdmissionFee}
            onValueChange={setApplyAdmissionFee}
            thumbColor={applyAdmissionFee ? colors.primary : '#f4f3f4'}
            trackColor={{ false: '#767577', true: `${colors.primary}50` }}
          />
        </View>

        <View style={styles.twoCol}>
          <Input
            testID="readmission-admission-fee-input"
            label="Admission Fee (₹)"
            keyboardType="numeric"
            editable={applyAdmissionFee}
            value={formData.admissionPrice}
            onChangeText={(t) => setFormData((p) => ({ ...p, admissionPrice: t }))}
            containerStyle={{ flex: 1 }}
          />
        </View>

        {formData.ptPlanType && ptAmtNum > 0 && (
          <View style={[styles.summaryLineRow, { marginBottom: 10 }]}>
            <Text style={[styles.summaryLineLabel, { color: theme.colors.textMuted }]}>
              Personal Training ({formData.ptPlanType})
            </Text>
            <Text testID="readmission-pt-amount" style={[styles.summaryLineValue, { color: theme.colors.text }]}>
              ₹{ptAmtNum.toLocaleString('en-IN')}
            </Text>
          </View>
        )}

        <Input
          testID="readmission-discount-input"
          label="Discount (₹)"
          keyboardType="numeric"
          placeholder="0"
          editable={basePrice > 0}
          value={formData.discountInput ?? (discountNum > 0 ? String(discountNum) : '')}
          onChangeText={(t) => setFormData((p) => ({ ...p, ...applyFormDiscount(t, sumBefore, p) }))}
        />

        <Input
          testID="readmission-total-payable"
          label="Total Payable (₹)"
          keyboardType="numeric"
          value={formData.LastPaymentAmount}
          onChangeText={(t) => {
            setFormData((p) => ({
              ...p,
              LastPaymentAmount: t,
              paidAmount: followPaid(p, t),
              discountInput: null,
            }));
          }}
        />

        <View ref={registerField?.('paidAmount')} collapsable={false}>
          <Input
            testID="readmission-paid-amount-input"
            label="Paid Amount (₹)"
            keyboardType="numeric"
            value={formData.paidAmount}
            onChangeText={(t) => {
              setFormData((p) => ({ ...p, paidAmount: t, paidTouched: t !== '' }));
              setPaidError('');
            }}
            error={
              paidError ||
              paidMissingError(formData.paidAmount, formData.LastPaymentAmount) ||
              paidOverTotalError(formData)
            }
            errorTestID="error-readmission-paid"
            containerStyle={{ marginTop: 10, marginBottom: pendingAmt > 0 ? 8 : 0 }}
          />
        </View>

        <MoneySummary
          testID="readmission-money-summary"
          rows={[
            { label: 'Subtotal', value: totalPayable + discountNum },
            { label: 'Discount', value: discountNum, minus: true },
            { label: 'Total', value: totalPayable, strong: true },
            { label: 'Paid', value: paidEmpty ? null : paidNum },
            { label: 'Due', value: paidEmpty ? null : pendingAmt, testID: 'readmission-due' },
          ]}
        />

        {pendingAmt > 0 && (
          <Text testID="readmission-pending-balance" style={[styles.pendingNotice, { color: colors.danger }]}>
            Pending Balance: ₹{pendingAmt.toLocaleString('en-IN')}
          </Text>
        )}
      </View>

      {/* Payment Mode */}
      <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>Payment Mode</Text>
      <View testID="readmission-payment-mode" style={styles.modePillRow}>
        {PAYMENT_MODES.map((mode) => {
          const active = formData.paymentMode === mode;
          return (
            <TouchableOpacity
              key={mode}
              testID={`readmission-payment-mode-${mode}`}
              onPress={() => setFormData((p) => ({ ...p, paymentMode: mode }))}
              style={[
                styles.modePill,
                {
                  backgroundColor: active ? colors.primary : theme.colors.surfaceElevated,
                  borderColor: active ? colors.primary : theme.colors.border,
                },
              ]}
            >
              <Text style={{ color: active ? '#fff' : theme.colors.text, fontSize: 12, fontWeight: '600' }}>
                {mode}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>

      <Input
        testID="readmission-remarks-input"
        label="Remarks"
        placeholder="Optional notes"
        value={formData.Remark || ''}
        onChangeText={(t) => setFormData((p) => ({ ...p, Remark: t }))}
      />

      {termsPoints.length > 0 && (
        <View
          testID="readmission-terms-list"
          style={[styles.termsBox, { backgroundColor: theme.colors.surfaceElevated, borderColor: theme.colors.border }]}
        >
          <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>Terms & Conditions</Text>
          {termsPoints.map((term, idx) => (
            <Text key={term.id || idx} style={[styles.termItem, { color: theme.colors.textMuted }]}>
              • {term.text}
            </Text>
          ))}
        </View>
      )}

      <View ref={registerField?.('agreeTerms')} collapsable={false} style={styles.termsRow}>
        <Switch
          testID="readmission-agree-terms-switch"
          value={!!formData.agreeTerms}
          onValueChange={(v) => setFormData((p) => ({ ...p, agreeTerms: v }))}
          thumbColor={formData.agreeTerms ? colors.primary : '#f4f3f4'}
          trackColor={{ false: '#767577', true: `${colors.primary}50` }}
        />
        <Text style={[styles.termsText, { color: theme.colors.textMuted }]}>
          {termsPoints.length > 0
            ? 'I agree to the terms and conditions outlined above.'
            : 'I agree to the terms and conditions.'}
        </Text>
      </View>

      <Button
        testID="readmission-submit-btn"
        title="Confirm"
        loading={submitting}
        onPress={handleSubmit}
        style={{ marginTop: 10 }}
      />

      {queuedReadmissions.length > 0 && (
        <View style={{ marginTop: 18 }}>
          <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>
            Waiting to sync
          </Text>
          {queuedReadmissions.map((item) => {
            const body = item.parsedBody || {};
            const amount = Number(body.LastPaymentAmount ?? body.paidAmount) || 0;
            const badge = getQueuedBadgeProps(item.status);
            return (
              <TouchableOpacity
                key={item.id}
                testID="queued-readmission-row"
                activeOpacity={0.8}
                onPress={() => navigation?.navigate?.('SyncStatus')}
                style={[
                  styles.pendingRow,
                  {
                    backgroundColor: theme.colors.surfaceElevated,
                    borderColor: 'rgba(245, 158, 11, 0.4)',
                  },
                ]}
              >
                <View style={{ flex: 1 }}>
                  <Text style={[styles.pendingTitle, { color: theme.colors.text }]} numberOfLines={1}>
                    {body.Name || 'Member'} • ₹{amount.toLocaleString('en-IN')}
                  </Text>
                  <Text style={[styles.pendingSub, { color: theme.colors.textMuted }]} numberOfLines={1}>
                    {body.PlanType ? `${body.PlanType} • ` : ''}
                    {body.PlanPeriod || 'Re-Admission'}
                  </Text>
                </View>
                <Badge label={badge.label} type={badge.type} size="sm" />
              </TouchableOpacity>
            );
          })}
        </View>
      )}

      <BillingSuccessModal
        visible={!!successModalData}
        onClose={() => {
          setSuccessModalData(null);
          resetForm();
        }}
        invoicePayload={successModalData?.invoicePayload}
        member={successModalData?.member}
        invoiceId={successModalData?.invoiceId}
        termsPoints={termsPoints}
        phone={successModalData?.phone}
        templateType="Re-Admission"
        memberName={successModalData?.memberName}
        amount={successModalData?.amount}
      />
    </View>
  );
}

const styles = StyleSheet.create({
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
    marginBottom: 10,
  },
  cardTitle: {
    fontSize: 18,
    fontWeight: '700',
    letterSpacing: -0.3,
  },
  cardSubtitle: {
    fontSize: 12,
    marginTop: 2,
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
  searchRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  foundBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 12,
    borderRadius: 10,
    borderWidth: 1,
    marginTop: 12,
  },
  foundName: {
    fontSize: 14,
    fontWeight: '700',
  },
  foundMeta: {
    fontSize: 12,
    marginTop: 2,
  },
  fieldLabel: {
    fontSize: 13,
    fontWeight: '600',
    marginBottom: 6,
  },
  twoCol: {
    flexDirection: 'row',
  },
  readonlyField: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 11,
    marginBottom: 14,
  },
  readonlyLabel: {
    fontSize: 12,
    fontWeight: '600',
  },
  readonlyValue: {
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
  modePillRow: {
    flexDirection: 'row',
    gap: 8,
    marginBottom: 16,
  },
  modePill: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 10,
    borderRadius: 10,
    borderWidth: 1,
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
  pendingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 12,
    borderRadius: 10,
    borderWidth: 1,
    marginBottom: 8,
    gap: 8,
  },
  pendingTitle: {
    fontSize: 13,
    fontWeight: '700',
  },
  pendingSub: {
    fontSize: 11,
    marginTop: 2,
  },
});
