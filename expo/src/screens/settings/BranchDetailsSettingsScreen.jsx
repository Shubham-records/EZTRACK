import React, { useState, useEffect, useCallback, useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  Image,
  Alert,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as ImagePicker from 'expo-image-picker';
import * as FileSystem from 'expo-file-system/legacy';
import { resizeSignatureImage } from '../../../modules/eztrack-whatsapp';
import { useTheme } from '../../context/ThemeContext';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import { api } from '../../services/api';
import { BILLING_CACHE_KEYS, loadBillingCache } from '../../services/billingCache';
import Input from '../../components/Input';
import SelectField from '../../components/SelectField';
import PhotoPicker from '../../components/PhotoPicker';
import Button from '../../components/Button';
import Badge from '../../components/Badge';
import Modal from '../../components/Modal';
import AccessDenied from '../../components/AccessDenied';
import { colors } from '../../theme/colors';
import {
  SettingsSubHeader,
  OfflineOnlineOnlyNotice,
  ensureOnlineOrToast,
  syncBranchDetailsCache,
} from './settingsShared';

const MAX_SIGNATORY_LENGTH = 80;
const MAX_SIGNATURE_WIDTH = 480;
const MAX_SIGNATURE_DATA_URL_LENGTH = 200000;

const STATUS_OPTIONS = [
  { label: 'Active', value: true },
  { label: 'Inactive / Deactivated', value: false },
];

const EMPTY_BRANCH_FORM = {
  gymName: '',
  phoneCountryCode: '+91',
  phone: '',
  whatsapp: '',
  email: '',
  slogan: '',
  website: '',
  isActive: true,
  address: '',
  city: '',
  state: '',
  pincode: '',
  authorizedSignatory: '',
  signatureImage: '',
};

const toBranchForm = (branch = {}) => ({
  gymName: branch.gymName || '',
  phoneCountryCode: branch.phoneCountryCode || '+91',
  phone: branch.phone || '',
  whatsapp: branch.whatsapp || '',
  email: branch.email || '',
  slogan: branch.slogan || '',
  website: branch.website || '',
  isActive: branch.isActive !== false,
  address: branch.address || '',
  city: branch.city || '',
  state: branch.state || '',
  pincode: branch.pincode || '',
  authorizedSignatory: branch.authorizedSignatory || '',
  signatureImage: branch.signatureImage || '',
});

export default function BranchDetailsSettingsScreen({ navigation }) {
  const { theme } = useTheme();
  const { userRole, gymId, refreshProfile } = useAuth();
  const { showToast } = useToast();

  const [loading, setLoading] = useState(true);
  const [branches, setBranches] = useState([]);

  // Add/Edit Modal state
  const [modalVisible, setModalVisible] = useState(false);
  const [selectedBranch, setSelectedBranch] = useState(null);
  const [branchForm, setBranchForm] = useState(EMPTY_BRANCH_FORM);
  const [initialForm, setInitialForm] = useState(EMPTY_BRANCH_FORM);
  const [branchLogoPreview, setBranchLogoPreview] = useState(null);
  const [branchLogoAsset, setBranchLogoAsset] = useState(null);
  const [gymNameError, setGymNameError] = useState('');
  const [saving, setSaving] = useState(false);
  const [deletingLogo, setDeletingLogo] = useState(false);

  const fetchBranches = useCallback(async () => {
    if (userRole === 'STAFF') {
      setLoading(false);
      return;
    }
    try {
      setLoading(true);
      const res = await api.get('/api/branch-details/all?include_logo=true', {
        skipOfflineQueue: true,
      });
      if (res.ok && Array.isArray(res.data)) {
        setBranches(res.data);
      } else {
        const cached = await loadBillingCache(BILLING_CACHE_KEYS.BRANCH_DETAILS, gymId);
        if (cached?.data) {
          setBranches([cached.data]);
        } else if (res.status !== 0) {
          showToast(api.extractErrorMessage(res.data, 'Failed to load branches'), 'error');
        }
      }
    } catch (_) {
      showToast('Failed to load branches', 'error');
    } finally {
      setLoading(false);
    }
  }, [gymId, showToast, userRole]);

  useEffect(() => {
    fetchBranches();
  }, [fetchBranches]);

  const openAddBranch = () => {
    setSelectedBranch(null);
    setBranchForm(EMPTY_BRANCH_FORM);
    setInitialForm(EMPTY_BRANCH_FORM);
    setBranchLogoPreview(null);
    setBranchLogoAsset(null);
    setGymNameError('');
    setModalVisible(true);
  };

  const openEditBranch = (branch) => {
    const mapped = toBranchForm(branch);
    setSelectedBranch(branch);
    setBranchForm(mapped);
    setInitialForm(mapped);
    setBranchLogoPreview(branch.logoUrl || null);
    setBranchLogoAsset(null);
    setGymNameError('');
    setModalVisible(true);
  };

  const isDirty = useMemo(
    () =>
      JSON.stringify(branchForm) !== JSON.stringify(initialForm) || Boolean(branchLogoAsset),
    [branchForm, initialForm, branchLogoAsset]
  );

  const handleDeleteBranchLogo = async () => {
    if (branchLogoAsset) {
      setBranchLogoAsset(null);
      setBranchLogoPreview(selectedBranch?.logoUrl || null);
      showToast('Selection cleared', 'success');
      return;
    }
    if (!selectedBranch) {
      setBranchLogoPreview(null);
      return;
    }
    if (!(await ensureOnlineOrToast(showToast))) return;

    Alert.alert('Delete Logo', 'Remove this branch logo?', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: async () => {
          setDeletingLogo(true);
          try {
            const url = selectedBranch.isDefault
              ? '/api/branch-details/logo'
              : `/api/branch-details/branch/${selectedBranch.id}/logo`;
            const res = await api.delete(url, { skipOfflineQueue: true });
            if (res.ok) {
              setBranchLogoPreview(null);
              setSelectedBranch((prev) =>
                prev ? { ...prev, logoUrl: null, hasLogo: false } : prev
              );
              showToast('Logo deleted successfully', 'success');
              fetchBranches();
              refreshProfile?.();
            } else {
              showToast(api.extractErrorMessage(res.data, 'Failed to delete logo'), 'error');
            }
          } catch (_) {
            showToast('Failed to delete logo', 'error');
          } finally {
            setDeletingLogo(false);
          }
        },
      },
    ]);
  };

  const handlePickSignature = async () => {
    try {
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) {
        showToast('Allow photo library access to pick a signature image', 'error');
        return;
      }
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: true,
        aspect: [3, 1],
        quality: 0.7,
        base64: true,
      });
      if (!result || result.canceled || !Array.isArray(result.assets) || !result.assets[0]?.uri) {
        return;
      }
      const asset = result.assets[0];

      // Resize to 480 px max width on Android native builds. Fall back to picker bytes in Expo Go.
      let dataUrl = await resizeSignatureImage(
        asset.uri,
        MAX_SIGNATURE_WIDTH,
        MAX_SIGNATURE_DATA_URL_LENGTH
      ).catch(() => null);

      if (!dataUrl) {
        const rawMime = String(asset.mimeType || '').toLowerCase();
        const ext = asset.uri.split('?')[0].split('.').pop()?.toLowerCase();
        const isPng = rawMime === 'image/png' || (!rawMime && ext === 'png');
        const encoding = FileSystem.EncodingType?.Base64 || 'base64';
        const base64 = isPng
          ? await FileSystem.readAsStringAsync(asset.uri, { encoding })
          : asset.base64 || (await FileSystem.readAsStringAsync(asset.uri, { encoding }));
        if (!base64) {
          showToast('Could not read the selected image', 'error');
          return;
        }
        const mime = isPng ? 'image/png' : 'image/jpeg';
        dataUrl = `data:${mime};base64,${base64}`;
      }

      if (
        !dataUrl.startsWith('data:image/png;base64,') &&
        !dataUrl.startsWith('data:image/jpeg;base64,')
      ) {
        showToast('Select a PNG or JPEG image', 'error');
        return;
      }
      if (dataUrl.length > MAX_SIGNATURE_DATA_URL_LENGTH) {
        showToast('Signature image exceeds 200,000 characters. Choose a smaller image.', 'error');
        return;
      }

      setBranchForm((p) => ({ ...p, signatureImage: dataUrl }));
    } catch (_) {
      showToast('Failed to process signature image', 'error');
    }
  };

  const handleSaveBranch = async () => {
    if (!branchForm.gymName.trim()) {
      setGymNameError('Branch name is required');
      showToast('Branch name is required', 'error');
      return;
    }
    if (!(await ensureOnlineOrToast(showToast))) return;

    setSaving(true);
    try {
      let branchId = selectedBranch?.id;
      const payload = {
        gymName: branchForm.gymName.trim(),
        phoneCountryCode: branchForm.phoneCountryCode.trim() || '+91',
        phone: branchForm.phone.trim() || null,
        whatsapp: branchForm.whatsapp.trim() || null,
        email: branchForm.email.trim() || null,
        slogan: branchForm.slogan.trim() || null,
        website: branchForm.website.trim() || null,
        address: branchForm.address.trim() || null,
        city: branchForm.city.trim() || null,
        state: branchForm.state.trim() || null,
        pincode: branchForm.pincode.trim() || null,
        authorizedSignatory: branchForm.authorizedSignatory.trim() || null,
        signatureImage: branchForm.signatureImage || null,
        ...(selectedBranch ? { isActive: branchForm.isActive } : {}),
      };
      // An old cached branch has no signature fields. Do not clear the saved values.
      ['authorizedSignatory', 'signatureImage'].forEach((key) => {
        if (selectedBranch && !(key in selectedBranch) && !payload[key]) delete payload[key];
      });

      if (selectedBranch) {
        const url = selectedBranch.isDefault
          ? '/api/branch-details'
          : `/api/branch-details/branch/${selectedBranch.id}`;
        const res = await api.put(url, payload, { skipOfflineQueue: true });
        if (!res.ok) {
          throw new Error(api.extractErrorMessage(res.data, 'Failed to update branch details'));
        }
      } else {
        const res = await api.post('/api/branch-details/branch', payload, {
          skipOfflineQueue: true,
        });
        if (!res.ok) {
          throw new Error(api.extractErrorMessage(res.data, 'Failed to create branch'));
        }
        branchId = res.data?.id;
      }

      if (branchLogoAsset && branchId) {
        const uploadUrl =
          selectedBranch?.isDefault || (!selectedBranch && branches.length === 0)
            ? '/api/branch-details/logo'
            : `/api/branch-details/branch/${branchId}/logo`;
        const logoRes = await api.uploadFile(
          uploadUrl,
          branchLogoAsset.uri,
          branchLogoAsset.fileName,
          branchLogoAsset.mimeType,
          'file',
          { skipOfflineQueue: true }
        );
        if (!logoRes.ok) {
          throw new Error(api.extractErrorMessage(logoRes.data, logoRes.error || 'Failed to upload branch logo'));
        }
      }

      // Sync default branch cache for billing forms & refresh AuthContext header/drawer
      const defRes = await api.get('/api/branch-details', { skipOfflineQueue: true });
      if (defRes.ok && defRes.data) {
        await syncBranchDetailsCache(defRes.data, gymId);
      }
      refreshProfile?.();

      showToast(
        selectedBranch ? 'Branch details updated successfully' : 'Branch created successfully',
        'success'
      );
      setModalVisible(false);
      setSelectedBranch(null);
      setBranchLogoAsset(null);
      fetchBranches();
    } catch (e) {
      showToast(e?.message || 'Failed to save branch details', 'error');
    } finally {
      setSaving(false);
    }
  };

  if (userRole === 'STAFF') {
    return (
      <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
        <SettingsSubHeader
          title="Branch Details"
          onBack={() => navigation.goBack()}
          testIDPrefix="settings-branch"
        />
        <AccessDenied detail="Settings are only available to managers and owners." />
      </View>
    );
  }

  return (
    <View style={[styles.container, { backgroundColor: theme.colors.background }]}>
      <SettingsSubHeader
        title="Branch Details"
        subtitle="Manage locations, contacts & logos"
        onBack={() => navigation.goBack()}
        testIDPrefix="settings-branch"
        rightAction={
          <TouchableOpacity
            testID="settings-branch-add-btn"
            onPress={openAddBranch}
            style={[styles.headerAddBtn, { backgroundColor: colors.primaryMuted }]}
          >
            <Ionicons name="add" size={18} color={colors.primary} />
            <Text style={[styles.headerAddText, { color: colors.primary }]}>Add Branch</Text>
          </TouchableOpacity>
        }
      />

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator size="large" color={colors.primary} />
        </View>
      ) : (
        <ScrollView contentContainerStyle={styles.scrollContent}>
          <OfflineOnlineOnlyNotice />

          {branches.map((branch) => {
            const addr = [branch.address, branch.city, branch.state, branch.pincode]
              .filter(Boolean)
              .join(', ');
            const isActive = branch.isActive !== false;
            return (
              <View
                key={branch.id}
                testID={`settings-branch-card-${branch.id}`}
                style={[
                  styles.card,
                  { backgroundColor: theme.colors.card, borderColor: theme.colors.cardBorder },
                ]}
              >
                <View style={styles.branchHeader}>
                  <View
                    style={[
                      styles.logoBox,
                      {
                        backgroundColor: theme.colors.surfaceElevated,
                        borderColor: theme.colors.border,
                      },
                    ]}
                  >
                    {branch.logoUrl ? (
                      <Image
                        source={{ uri: branch.logoUrl }}
                        style={styles.logoImg}
                        resizeMode="contain"
                      />
                    ) : (
                      <Ionicons name="business-outline" size={24} color={theme.colors.textDim} />
                    )}
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.branchName, { color: theme.colors.text }]} numberOfLines={1}>
                      {branch.gymName}
                    </Text>
                    {branch.slogan ? (
                      <Text style={[styles.branchSlogan, { color: theme.colors.textDim }]} numberOfLines={1}>
                        {branch.slogan}
                      </Text>
                    ) : null}
                    <View style={styles.badgesRow}>
                      {branch.isDefault ? <Badge label="Default" type="warning" size="sm" /> : null}
                      <Badge
                        label={isActive ? 'Active' : 'Inactive'}
                        type={isActive ? 'success' : 'info'}
                        size="sm"
                      />
                    </View>
                  </View>
                </View>

                <View style={[styles.metaBlock, { borderTopColor: theme.colors.border }]}>
                  {branch.phone ? (
                    <Text style={[styles.metaLine, { color: theme.colors.textMuted }]}>
                      Ph: {branch.phoneCountryCode || '+91'} {branch.phone}
                    </Text>
                  ) : null}
                  {branch.whatsapp ? (
                    <Text style={[styles.metaLine, { color: theme.colors.textMuted }]}>
                      WA: {branch.phoneCountryCode || '+91'} {branch.whatsapp}
                    </Text>
                  ) : null}
                  {branch.email ? (
                    <Text style={[styles.metaLine, { color: theme.colors.textMuted }]}>
                      Email: {branch.email}
                    </Text>
                  ) : null}
                  {addr ? (
                    <Text style={[styles.metaLine, { color: theme.colors.textDim }]} numberOfLines={2}>
                      {addr}
                    </Text>
                  ) : null}
                </View>

                <Button
                  testID={`settings-branch-edit-${branch.id}`}
                  title="Edit Details"
                  variant="outline"
                  size="sm"
                  icon={<Ionicons name="create-outline" size={15} color={theme.colors.text} />}
                  onPress={() => openEditBranch(branch)}
                  style={{ marginTop: 12 }}
                />
              </View>
            );
          })}
        </ScrollView>
      )}

      <Modal
        visible={modalVisible}
        onClose={() => setModalVisible(false)}
        isDirty={isDirty}
        title={selectedBranch ? `Edit Branch: ${selectedBranch.gymName}` : 'Add New Branch'}
        subtitle="Appears on invoices, receipts, and WhatsApp messages"
      >
        <PhotoPicker
          testID="settings-branch-logo-picker"
          label="Branch Logo"
          value={branchLogoPreview}
          loading={deletingLogo}
          onChange={(picked) => {
            if (picked) {
              setBranchLogoAsset(picked);
              setBranchLogoPreview(picked.uri);
            }
          }}
          onRemove={handleDeleteBranchLogo}
        />

        <Input
          testID="settings-branch-gym-name"
          label="Branch / Gym Name"
          placeholder="Branch name"
          value={branchForm.gymName}
          onChangeText={(t) => {
            setGymNameError('');
            setBranchForm((p) => ({ ...p, gymName: t }));
          }}
          error={gymNameError}
          errorTestID="settings-branch-gym-name-error"
          required
        />

        <Input
          testID="settings-branch-country-code"
          label="Phone Country Code"
          placeholder="+91"
          value={branchForm.phoneCountryCode}
          onChangeText={(t) => setBranchForm((p) => ({ ...p, phoneCountryCode: t }))}
        />

        <Input
          testID="settings-branch-phone"
          label="Phone"
          placeholder="Phone number"
          keyboardType="phone-pad"
          value={branchForm.phone}
          onChangeText={(t) => setBranchForm((p) => ({ ...p, phone: t }))}
        />

        <Input
          testID="settings-branch-whatsapp"
          label="WhatsApp"
          placeholder="WhatsApp number"
          keyboardType="phone-pad"
          value={branchForm.whatsapp}
          onChangeText={(t) => setBranchForm((p) => ({ ...p, whatsapp: t }))}
        />

        <Input
          testID="settings-branch-email"
          label="Email"
          placeholder="Email address"
          keyboardType="email-address"
          autoCapitalize="none"
          value={branchForm.email}
          onChangeText={(t) => setBranchForm((p) => ({ ...p, email: t }))}
        />

        <Input
          testID="settings-branch-slogan"
          label="Slogan / Tagline"
          placeholder="e.g. Train Hard, Stay Fit"
          value={branchForm.slogan}
          onChangeText={(t) => setBranchForm((p) => ({ ...p, slogan: t }))}
        />

        <Input
          testID="settings-branch-website"
          label="Website"
          placeholder="https://"
          autoCapitalize="none"
          value={branchForm.website}
          onChangeText={(t) => setBranchForm((p) => ({ ...p, website: t }))}
        />

        <SelectField
          testID="settings-branch-status"
          label="Status"
          value={branchForm.isActive}
          options={STATUS_OPTIONS}
          disabled={Boolean(selectedBranch?.isDefault)}
          onChange={(val) => setBranchForm((p) => ({ ...p, isActive: Boolean(val) }))}
        />

        <Input
          testID="settings-branch-address"
          label="Address"
          placeholder="Full address"
          value={branchForm.address}
          onChangeText={(t) => setBranchForm((p) => ({ ...p, address: t }))}
        />

        <Input
          testID="settings-branch-city"
          label="City"
          placeholder="City"
          value={branchForm.city}
          onChangeText={(t) => setBranchForm((p) => ({ ...p, city: t }))}
        />

        <Input
          testID="settings-branch-state"
          label="State"
          placeholder="State"
          value={branchForm.state}
          onChangeText={(t) => setBranchForm((p) => ({ ...p, state: t }))}
        />

        <Input
          testID="settings-branch-pincode"
          label="Pincode"
          placeholder="Pincode"
          keyboardType="numeric"
          value={branchForm.pincode}
          onChangeText={(t) => setBranchForm((p) => ({ ...p, pincode: t }))}
        />

        <Input
          testID="settings-branch-signatory"
          label="Authorized Signatory Name"
          placeholder="e.g. Rajesh Kumar"
          maxLength={MAX_SIGNATORY_LENGTH}
          value={branchForm.authorizedSignatory}
          onChangeText={(t) => {
            setBranchForm((p) => ({ ...p, authorizedSignatory: t.slice(0, MAX_SIGNATORY_LENGTH) }));
          }}
        />

        <Text style={[styles.fieldLabel, { color: theme.colors.text }]}>Signature Image</Text>
        <Text style={[styles.helperText, { color: theme.colors.textDim }]}>
          PNG or JPEG image, resized to 480 px width.
        </Text>

        {branchForm.signatureImage ? (
          <View style={[styles.signaturePreviewBox, { borderColor: theme.colors.border }]}>
            <Image
              testID="settings-branch-signature-preview"
              source={{ uri: branchForm.signatureImage }}
              style={styles.signaturePreviewImg}
              resizeMode="contain"
            />
          </View>
        ) : null}

        <View style={styles.signatureActionsRow}>
          <Button
            testID="settings-branch-signature-pick"
            title={branchForm.signatureImage ? 'Change Signature' : 'Pick Signature'}
            variant="outline"
            size="sm"
            onPress={handlePickSignature}
            style={{ flex: 1 }}
          />
          {branchForm.signatureImage ? (
            <Button
              testID="settings-branch-signature-remove"
              title="Remove"
              variant="danger"
              size="sm"
              onPress={() => setBranchForm((p) => ({ ...p, signatureImage: '' }))}
              style={{ flex: 1 }}
            />
          ) : null}
        </View>

        <Button
          testID="settings-branch-save-btn"
          title={saving ? 'Saving...' : 'Save Branch Details'}
          loading={saving}
          onPress={handleSaveBranch}
        />
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  scrollContent: { padding: 16, paddingBottom: 32, gap: 14 },
  headerAddBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 10,
    gap: 4,
  },
  headerAddText: { fontSize: 13, fontWeight: '700' },
  card: {
    borderRadius: 16,
    padding: 16,
    borderWidth: 1,
  },
  branchHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  logoBox: {
    width: 56,
    height: 56,
    borderRadius: 12,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  logoImg: { width: '100%', height: '100%' },
  branchName: { fontSize: 16, fontWeight: '700' },
  branchSlogan: { fontSize: 12, fontStyle: 'italic', marginTop: 2 },
  badgesRow: { flexDirection: 'row', gap: 6, marginTop: 6 },
  metaBlock: {
    marginTop: 12,
    paddingTop: 10,
    borderTopWidth: 1,
    gap: 4,
  },
  metaLine: { fontSize: 12 },
  fieldLabel: {
    fontSize: 13,
    fontWeight: '600',
    marginBottom: 4,
  },
  helperText: {
    fontSize: 12,
    marginBottom: 10,
  },
  signaturePreviewBox: {
    height: 96,
    borderRadius: 12,
    borderWidth: 1,
    backgroundColor: '#ffffff',
    padding: 8,
    marginBottom: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  signaturePreviewImg: {
    width: '100%',
    height: '100%',
  },
  signatureActionsRow: {
    flexDirection: 'row',
    gap: 10,
  },
});
