import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Switch,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { addMonths, addYears, addDays, subDays, format, parse } from 'date-fns';
import { useTheme } from '../../context/ThemeContext';
import { useToast } from '../../context/ToastContext';
import { useAuth } from '../../context/AuthContext';
import { useSync } from '../../context/SyncContext';
import { api } from '../../services/api';
import { saveBillingCache, loadBillingCache } from '../../services/billingCache';
import { loadMembersCache } from '../../services/membersCache';
import { OUTBOX_STATUS } from '../../services/outbox';
import Input from '../../components/Input';
import Button from '../../components/Button';
import Badge from '../../components/Badge';
import { colors } from '../../theme/colors';

const DEFAULT_PERIODS = ['Monthly', 'Quarterly', 'HalfYearly', 'Yearly', 'Daily'];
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
  extraDays: '0',
  agreeTerms: true,
  admissionPrice: '0',
  extraAmount: '0',
  paymentMode: 'CASH',
  paidAmount: '',
  ptPlanType: '',
  ptAmount: '0',
});

export default function ReAdmissionTab({ navigation }) {
  const { theme } = useTheme();
  const { showToast } = useToast();
  const { gymId, userId } = useAuth();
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
  const [formData, setFormData] = useState(EMPTY_FORM);

  const [plans, setPlans] = useState([]);
  const [pricingMatrix, setPricingMatrix] = useState({});
  const [ptPlans, setPtPlans] = useState([]);
  const [ptPricingMatrix, setPtPricingMatrix] = useState({});
  const [enablePersonalTraining, setEnablePersonalTraining] = useState(false);
  const [applyAdmissionFee, setApplyAdmissionFee] = useState(true);
  const [isAdmissionActive, setIsAdmissionActive] = useState(false);
  const [showingSavedConfig, setShowingSavedConfig] = useState(false);
  const [gymSettings, setGymSettings] = useState({
    admissionFee: 0,
    reAdmissionFee: 0,
    readmissionDiscount: 50,
    admissionExpiryDays: 365,
  });

  // Load pricing matrix and gym settings on mount
  useEffect(() => {
    const applyConfig = ({ pricing, pt, settings }) => {
      if (pricing) {
        setPricingMatrix(pricing);
        setPlans(Object.keys(pricing));
      }
      if (pt) {
        setPtPricingMatrix(pt);
        setPtPlans(Object.keys(pt));
      }
      if (settings) {
        const sv = {
          admissionFee: parseFloat(settings.admissionFee) || 0,
          reAdmissionFee: parseFloat(settings.reAdmissionFee) || 0,
          readmissionDiscount: parseFloat(settings.readmissionDiscount) || 50,
          admissionExpiryDays: parseInt(settings.admissionExpiryDays, 10) || 365,
        };
        setGymSettings(sv);
        setFormData((prev) => ({ ...prev, admissionPrice: String(sv.reAdmissionFee) }));
        if (settings.enablePersonalTraining) {
          setEnablePersonalTraining(true);
        }
      }
    };

    const loadConfig = async () => {
      try {
        const [pricingRes, settingsRes, ptRes] = await Promise.all([
          api.get('/api/settings/pricing/member-matrix'),
          api.get('/api/settings'),
          api.get('/api/settings/pricing/pt-matrix'),
        ]);

        const fresh = {
          pricing: pricingRes.ok && pricingRes.data ? pricingRes.data : null,
          pt: ptRes.ok && ptRes.data ? ptRes.data : null,
          settings: settingsRes.ok && settingsRes.data ? settingsRes.data : null,
        };

        if (fresh.pricing && fresh.pt && fresh.settings) {
          applyConfig(fresh);
          setShowingSavedConfig(false);
          saveBillingCache('readmission_config', fresh, gymId);
          return;
        }

        // Offline / unreachable: use the last saved config for this gym.
        const cached = await loadBillingCache('readmission_config', gymId);
        if (cached?.data) {
          applyConfig(cached.data);
          setShowingSavedConfig(true);
        } else {
          applyConfig(fresh);
        }
      } catch (_) {}
    };
    loadConfig();
  }, [gymId]);

  const computeBasePrice = useCallback(
    (planType, planPeriod) => {
      if (!planType || !planPeriod) return 0;
      const cfg = pricingMatrix[planType]?.[planPeriod];
      return cfg && cfg.price ? parseFloat(cfg.price) || 0 : 0;
    },
    [pricingMatrix]
  );

  // Recompute PT amount
  useEffect(() => {
    if (!formData.ptPlanType || !formData.PlanPeriod) {
      setFormData((prev) => ({ ...prev, ptAmount: '0' }));
      return;
    }
    const cfg = ptPricingMatrix[formData.ptPlanType]?.[formData.PlanPeriod];
    const amt = cfg && cfg.price ? parseFloat(cfg.price) || 0 : 0;
    setFormData((prev) => ({ ...prev, ptAmount: String(amt) }));
  }, [formData.ptPlanType, formData.PlanPeriod, ptPricingMatrix]);

  // Recompute extra amount when extraDays / plan changes
  useEffect(() => {
    const base = computeBasePrice(formData.PlanType, formData.PlanPeriod);
    const days = parseInt(formData.extraDays, 10) || 0;
    if (days <= 0 || base <= 0) {
      setFormData((prev) => ({ ...prev, extraAmount: '0' }));
      return;
    }
    const durationMap = { Monthly: 30, Quarterly: 90, HalfYearly: 180, Yearly: 365 };
    const duration = durationMap[formData.PlanPeriod] || 30;
    const calc = Math.round((base / duration) * days);
    setFormData((prev) => ({ ...prev, extraAmount: String(calc) }));
  }, [formData.extraDays, formData.PlanType, formData.PlanPeriod, computeBasePrice]);

  // Recompute total when pricing inputs change
  useEffect(() => {
    const base = computeBasePrice(formData.PlanType, formData.PlanPeriod);
    if (plans.length === 0 && base === 0) return;
    const adm = applyAdmissionFee ? parseFloat(formData.admissionPrice) || 0 : 0;
    const extra = parseFloat(formData.extraAmount) || 0;
    const pt = formData.ptPlanType ? parseFloat(formData.ptAmount) || 0 : 0;
    const total = base + adm + extra + pt;
    setFormData((prev) => ({
      ...prev,
      LastPaymentAmount: String(total),
      paidAmount: String(total),
    }));
  }, [
    formData.PlanType,
    formData.PlanPeriod,
    formData.admissionPrice,
    formData.extraAmount,
    formData.ptPlanType,
    formData.ptAmount,
    applyAdmissionFee,
    plans.length,
    computeBasePrice,
  ]);

  // Recompute NextDuedate & MembershipExpiryDate
  useEffect(() => {
    if (!formData.PlanPeriod || !formData.DateOfReJoin) return;
    try {
      const joinDate = parse(formData.DateOfReJoin, 'yyyy-MM-dd', new Date());
      if (isNaN(joinDate.getTime())) return;

      let expiryDate = joinDate;
      switch (formData.PlanPeriod) {
        case 'Monthly':
          expiryDate = subDays(addMonths(joinDate, 1), 1);
          break;
        case 'Quarterly':
          expiryDate = subDays(addMonths(joinDate, 3), 1);
          break;
        case 'HalfYearly':
          expiryDate = subDays(addMonths(joinDate, 6), 1);
          break;
        case 'Yearly':
          expiryDate = subDays(addYears(joinDate, 1), 1);
          break;
        case 'Daily':
          expiryDate = joinDate;
          break;
        default:
          break;
      }

      const extra = parseInt(formData.extraDays, 10) || 0;
      if (extra > 0) expiryDate = addDays(expiryDate, extra);

      const isDaily = formData.PlanPeriod === 'Daily';
      const nextDueDate = isDaily ? addDays(expiryDate, 1) : expiryDate;

      let admissionExpiryDate = '';
      if (!isDaily) {
        admissionExpiryDate = format(
          addDays(nextDueDate, gymSettings.admissionExpiryDays || 365),
          'yyyy-MM-dd'
        );
      }

      setFormData((prev) => ({
        ...prev,
        MembershipExpiryDate: admissionExpiryDate,
        NextDuedate: format(nextDueDate, 'yyyy-MM-dd'),
      }));
    } catch (_) {}
  }, [formData.PlanPeriod, formData.DateOfReJoin, formData.extraDays, gymSettings.admissionExpiryDays]);

  const fetchClientData = async () => {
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
            admissionPrice: String(gymSettings.reAdmissionFee || 0),
          });
          setIsAdmissionActive(false);
          showToast('Client not found', 'error');
          return;
        }
        showToast(api.extractErrorMessage(res.data, 'Failed to fetch client'), 'error');
        return;
      }

      const data = res.data;
      showToast('Client found', 'success');

      let admissionActive = false;
      let computedAdmissionPrice = gymSettings.reAdmissionFee;
      if (data.DateOfJoining) {
        try {
          const joinDate = parse(data.DateOfJoining, 'yyyy-MM-dd', new Date());
          const daysSinceJoining = Math.floor((new Date() - joinDate) / (1000 * 60 * 60 * 24));
          if (daysSinceJoining <= gymSettings.admissionExpiryDays) {
            admissionActive = true;
            computedAdmissionPrice = Math.round(
              gymSettings.admissionFee * (gymSettings.readmissionDiscount / 100)
            );
          }
        } catch (_) {}
      }

      setIsAdmissionActive(admissionActive);
      setFormData((prev) => ({
        ...prev,
        ...data,
        MembershipReceiptnumber: String(data.MembershipReceiptnumber || cleanNum),
        Age: data.Age != null ? String(data.Age) : '',
        height: data.height != null ? String(data.height) : '',
        weight: data.weight != null ? String(data.weight) : '',
        RenewalReceiptNumber: data.RenewalReceiptNumber != null ? String(data.RenewalReceiptNumber) : '',
        extraDays: '0',
        DateOfReJoin: format(new Date(), 'yyyy-MM-dd'),
        admissionPrice: String(computedAdmissionPrice),
        paymentMode: prev.paymentMode || 'CASH',
        agreeTerms: true,
      }));
    } catch (_) {
      showToast('Network error while searching client', 'error');
    } finally {
      setSearching(false);
    }
  };

  const handleSubmit = async () => {
    if (!formData.Name || !formData.MembershipReceiptnumber) {
      showToast('Search and select a valid Client ID first', 'error');
      return;
    }
    if (!formData.PlanType || !formData.PlanPeriod) {
      showToast('Please select a Plan and Duration', 'error');
      return;
    }
    if (!formData.agreeTerms) {
      showToast('Please agree to the terms and conditions', 'error');
      return;
    }

    const receiptNum = parseInt(formData.MembershipReceiptnumber, 10);
    if (isNaN(receiptNum)) {
      showToast('Invalid Client ID', 'error');
      return;
    }

    const totalNum = parseFloat(formData.LastPaymentAmount) || 0;
    const paidNum = formData.paidAmount === '' ? totalNum : parseFloat(formData.paidAmount) || 0;
    const ageNum = formData.Age ? parseInt(formData.Age, 10) : NaN;
    const heightNum = formData.height ? parseFloat(formData.height) : NaN;
    const weightNum = formData.weight ? parseInt(formData.weight, 10) : NaN;
    const renewalReceiptNum = formData.RenewalReceiptNumber
      ? parseInt(formData.RenewalReceiptNumber, 10)
      : NaN;

    setSubmitting(true);
    try {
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
        LastPaymentDate: formData.DateOfReJoin || null,
        NextDuedate: formData.NextDuedate || null,
        LastPaymentAmount: totalNum,
        paidAmount: paidNum,
        paymentMode: formData.paymentMode || 'CASH',
        admissionPrice: applyAdmissionFee ? parseFloat(formData.admissionPrice) || 0 : 0,
        extraAmount: parseFloat(formData.extraAmount) || 0,
        extraDays: parseInt(formData.extraDays, 10) || 0,
        RenewalReceiptNumber: !isNaN(renewalReceiptNum) ? renewalReceiptNum : null,
        Remark: formData.Remark ? String(formData.Remark).trim() || null : null,
        agreeTerms: !!formData.agreeTerms,
        ptPlanType: formData.ptPlanType || null,
        ptPlanPeriod: formData.ptPlanType ? String(formData.PlanPeriod) : null,
        ptAmount: formData.ptPlanType ? parseFloat(formData.ptAmount) || 0 : 0,
      };

      const res = await api.post('/api/members/re-admission', payload, {
        label: `Re-admission – ${payload.Name}`,
        entityType: 'member_readmission',
      });
      if (res.ok) {
        showToast(
          res.queued ? 'Saved offline, will sync' : res.data?.message || 'Re-Admission saved successfully!',
          'success'
        );
        setClientNumber('');
        setIsAdmissionActive(false);
        setFormData({
          ...EMPTY_FORM(),
          admissionPrice: String(gymSettings.reAdmissionFee || 0),
        });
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

  const durationOptions =
    formData.PlanType && pricingMatrix[formData.PlanType]
      ? Object.keys(pricingMatrix[formData.PlanType])
      : DEFAULT_PERIODS;

  const planOptions = plans.length > 0 ? plans : ['Gym', 'Gym & Cardio', 'Personal Training'];
  const totalPayable = parseFloat(formData.LastPaymentAmount) || 0;
  const paidNum = formData.paidAmount === '' ? totalPayable : parseFloat(formData.paidAmount) || 0;
  const pendingAmt = Math.max(0, totalPayable - paidNum);

  return (
    <View style={[styles.card, { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder }]}>
      <Text style={[styles.cardTitle, { color: theme.colors.text }]}>Member Re-Admission</Text>
      <Text style={[styles.cardSubtitle, { color: theme.colors.textDim }]}>
        Look up an existing client by ID and process re-admission billing
      </Text>
      {showingSavedConfig && (
        <Text
          testID="readmission-cached-note"
          style={{ color: theme.colors.textDim, fontSize: 12, marginBottom: 8 }}
        >
          Offline - showing saved list
        </Text>
      )}

      {/* Search by Client ID */}
      <View style={styles.searchRow}>
        <View style={{ flex: 1, marginRight: 8 }}>
          <Input
            testID="readmission-client-input"
            label="Client ID (Receipt #)"
            placeholder="e.g. 101"
            keyboardType="numeric"
            value={clientNumber}
            onChangeText={setClientNumber}
            containerStyle={{ marginBottom: 0 }}
          />
        </View>
        <Button
          title="Search"
          size="md"
          loading={searching}
          onPress={fetchClientData}
          style={{ marginTop: 20 }}
        />
      </View>

      {formData.Name ? (
        <View style={[styles.foundBanner, { backgroundColor: `${colors.success}15`, borderColor: `${colors.success}40` }]}>
          <Ionicons name="checkmark-circle" size={20} color={colors.success} style={{ marginRight: 8 }} />
          <View style={{ flex: 1 }}>
            <Text style={[styles.foundName, { color: theme.colors.text }]}>{formData.Name}</Text>
            <Text style={[styles.foundMeta, { color: theme.colors.textMuted }]}>
              Client #{formData.MembershipReceiptnumber} • {formData.PlanType || 'N/A'} ({formData.PlanPeriod || 'N/A'}) • {formData.computed_status || 'Expired'}
            </Text>
          </View>
        </View>
      ) : null}

      {/* Plan selector */}
      <Text style={[styles.fieldLabel, { color: theme.colors.text, marginTop: 14 }]}>Plan</Text>
      <View style={styles.chipWrap}>
        {planOptions.map((plan) => {
          const active = formData.PlanType === plan;
          return (
            <TouchableOpacity
              key={plan}
              onPress={() => setFormData((p) => ({ ...p, PlanType: plan }))}
              style={[
                styles.chip,
                {
                  backgroundColor: active ? colors.primary : theme.colors.surfaceElevated,
                  borderColor: active ? colors.primary : theme.colors.border,
                },
              ]}
            >
              <Text style={{ color: active ? '#fff' : theme.colors.text, fontSize: 12, fontWeight: '600' }}>
                {plan}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>

      {/* Duration selector */}
      <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>Duration</Text>
      <View style={styles.chipWrap}>
        {durationOptions.map((period) => {
          const active = formData.PlanPeriod === period;
          return (
            <TouchableOpacity
              key={period}
              onPress={() => setFormData((p) => ({ ...p, PlanPeriod: period }))}
              style={[
                styles.chip,
                {
                  backgroundColor: active ? colors.primary : theme.colors.surfaceElevated,
                  borderColor: active ? colors.primary : theme.colors.border,
                },
              ]}
            >
              <Text style={{ color: active ? '#fff' : theme.colors.text, fontSize: 12, fontWeight: '600' }}>
                {period}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>

      {enablePersonalTraining && ptPlans.length > 0 && (
        <>
          <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>Personal Training</Text>
          <View style={styles.chipWrap}>
            {['', ...ptPlans].map((pt) => {
              const active = formData.ptPlanType === pt;
              return (
                <TouchableOpacity
                  key={pt || 'none'}
                  onPress={() => setFormData((p) => ({ ...p, ptPlanType: pt }))}
                  style={[
                    styles.chip,
                    {
                      backgroundColor: active ? colors.primary : theme.colors.surfaceElevated,
                      borderColor: active ? colors.primary : theme.colors.border,
                    },
                  ]}
                >
                  <Text style={{ color: active ? '#fff' : theme.colors.text, fontSize: 12, fontWeight: '600' }}>
                    {pt || 'None'}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>
        </>
      )}

      <View style={styles.twoCol}>
        <Input
          label="Re-Join Date"
          placeholder="YYYY-MM-DD"
          value={formData.DateOfReJoin}
          onChangeText={(t) => setFormData((p) => ({ ...p, DateOfReJoin: t }))}
          containerStyle={{ flex: 1, marginRight: 8 }}
        />
        <Input
          label="Extra Days"
          keyboardType="numeric"
          value={formData.extraDays}
          onChangeText={(t) => setFormData((p) => ({ ...p, extraDays: t }))}
          containerStyle={{ flex: 1 }}
        />
      </View>

      {/* Admission Fee Toggle + Amount */}
      <View style={[styles.summaryBox, { backgroundColor: theme.colors.surfaceElevated, borderColor: theme.colors.border }]}>
        <View style={styles.switchRow}>
          <View style={{ flex: 1 }}>
            <Text style={[styles.fieldLabel, { color: theme.colors.text, marginBottom: 0 }]}>
              Apply Admission Fee
            </Text>
            {isAdmissionActive && (
              <Text style={{ color: colors.success, fontSize: 11, fontWeight: '600', marginTop: 2 }}>
                Active discount: {gymSettings.readmissionDiscount}% of ₹{gymSettings.admissionFee}
              </Text>
            )}
          </View>
          <Switch
            value={applyAdmissionFee}
            onValueChange={setApplyAdmissionFee}
            thumbColor={applyAdmissionFee ? colors.primary : '#f4f3f4'}
            trackColor={{ false: '#767577', true: `${colors.primary}50` }}
          />
        </View>

        <View style={styles.twoCol}>
          <Input
            label="Admission Fee (₹)"
            keyboardType="numeric"
            editable={applyAdmissionFee}
            value={formData.admissionPrice}
            onChangeText={(t) => setFormData((p) => ({ ...p, admissionPrice: t }))}
            containerStyle={{ flex: 1, marginRight: 8 }}
          />
          <Input
            label="Extra Charges (₹)"
            keyboardType="numeric"
            value={formData.extraAmount}
            onChangeText={(t) => setFormData((p) => ({ ...p, extraAmount: t }))}
            containerStyle={{ flex: 1 }}
          />
        </View>

        <View style={styles.twoCol}>
          <Input
            label="Total Payable (₹)"
            keyboardType="numeric"
            value={formData.LastPaymentAmount}
            onChangeText={(t) => setFormData((p) => ({ ...p, LastPaymentAmount: t }))}
            required
            containerStyle={{ flex: 1, marginRight: 8 }}
          />
          <Input
            label="Paid Amount (₹)"
            keyboardType="numeric"
            value={formData.paidAmount}
            onChangeText={(t) => setFormData((p) => ({ ...p, paidAmount: t }))}
            containerStyle={{ flex: 1 }}
          />
        </View>

        {pendingAmt > 0 && (
          <Text style={[styles.pendingNotice, { color: colors.danger }]}>
            Pending Balance: ₹{pendingAmt.toLocaleString('en-IN')}
          </Text>
        )}
      </View>

      {/* Payment Mode */}
      <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>Payment Mode</Text>
      <View style={styles.modePillRow}>
        {PAYMENT_MODES.map((mode) => {
          const active = formData.paymentMode === mode;
          return (
            <TouchableOpacity
              key={mode}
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
        label="Remarks"
        placeholder="Optional notes"
        value={formData.Remark || ''}
        onChangeText={(t) => setFormData((p) => ({ ...p, Remark: t }))}
      />

      <View style={styles.termsRow}>
        <Switch
          value={!!formData.agreeTerms}
          onValueChange={(v) => setFormData((p) => ({ ...p, agreeTerms: v }))}
          thumbColor={formData.agreeTerms ? colors.primary : '#f4f3f4'}
          trackColor={{ false: '#767577', true: `${colors.primary}50` }}
        />
        <Text style={[styles.termsText, { color: theme.colors.textMuted }]}>
          I agree to the terms and conditions.
        </Text>
      </View>

      <Button
        testID="readmission-submit-btn"
        title="Save Re-Admission"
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
  cardTitle: {
    fontSize: 18,
    fontWeight: '700',
    letterSpacing: -0.3,
  },
  cardSubtitle: {
    fontSize: 12,
    marginTop: 2,
    marginBottom: 16,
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
  chipWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 14,
  },
  chip: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 10,
    borderWidth: 1,
  },
  twoCol: {
    flexDirection: 'row',
  },
  summaryBox: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 12,
    marginBottom: 14,
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 10,
  },
  pendingNotice: {
    fontSize: 13,
    fontWeight: '700',
    textAlign: 'right',
    marginTop: -6,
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
