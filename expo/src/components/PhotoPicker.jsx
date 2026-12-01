import React, { useState, useEffect } from 'react';
import {
  View,
  Text,
  Image,
  TouchableOpacity,
  StyleSheet,
  Alert,
  ActivityIndicator,
} from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../context/ThemeContext';
import { colors } from '../theme/colors';

const getInitials = (name) =>
  (name || '?')
    .split(' ')
    .filter(Boolean)
    .map((w) => w[0])
    .join('')
    .slice(0, 2)
    .toUpperCase() || '?';

export default function PhotoPicker({
  label = 'Passport Photo',
  value = null,
  name = '',
  onChange,
  onRemove,
  disabled = false,
  loading = false,
  testID = 'photo-picker',
}) {
  const { theme } = useTheme();
  const [imgError, setImgError] = useState(false);

  useEffect(() => {
    setImgError(false);
  }, [value]);

  const extractAsset = (result) => {
    if (!result || result.canceled || !Array.isArray(result.assets) || result.assets.length === 0) {
      return null;
    }
    const asset = result.assets[0];
    if (!asset?.uri) return null;
    const ext = (asset.uri.split('?')[0].split('.').pop() || 'jpg').toLowerCase();
    const mimeType =
      asset.mimeType ||
      (ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg');
    const fileName =
      asset.fileName || `member_${Date.now()}.${ext === 'png' || ext === 'webp' ? ext : 'jpg'}`;
    return {
      uri: asset.uri,
      fileName,
      mimeType,
    };
  };

  const handleCamera = async () => {
    if (disabled || loading) return;
    try {
      const perm = await ImagePicker.requestCameraPermissionsAsync();
      if (!perm.granted) {
        Alert.alert(
          'Camera Permission Needed',
          'Please allow camera access in device settings to take a photo.'
        );
        return;
      }
      const result = await ImagePicker.launchCameraAsync({
        mediaTypes: ['images'],
        allowsEditing: true,
        aspect: [3, 4],
        quality: 0.7,
      });
      const picked = extractAsset(result);
      if (picked) {
        onChange?.(picked);
      }
    } catch (e) {
      Alert.alert('Camera Error', e?.message || 'Could not open camera.');
    }
  };

  const handleGallery = async () => {
    if (disabled || loading) return;
    try {
      const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) {
        Alert.alert(
          'Photo Library Permission Needed',
          'Please allow photo library access in device settings to choose a photo.'
        );
        return;
      }
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: true,
        aspect: [3, 4],
        quality: 0.7,
      });
      const picked = extractAsset(result);
      if (picked) {
        onChange?.(picked);
      }
    } catch (e) {
      Alert.alert('Gallery Error', e?.message || 'Could not open photo library.');
    }
  };

  const handleRemove = () => {
    if (disabled || loading) return;
    if (onRemove) {
      onRemove();
    } else {
      onChange?.(null);
    }
  };

  const hasValidPreview = Boolean(value && !imgError);

  return (
    <View testID={testID} style={styles.container}>
      {label ? (
        <Text style={[styles.label, { color: theme.colors.text }]}>{label}</Text>
      ) : null}

      <View
        style={[
          styles.card,
          {
            backgroundColor: theme.colors.inputBg,
            borderColor: theme.colors.border,
          },
        ]}
      >
        <View
          style={[
            styles.previewBox,
            {
              backgroundColor: theme.colors.surfaceElevated,
              borderColor: theme.colors.border,
            },
          ]}
        >
          {loading ? (
            <ActivityIndicator size="small" color={colors.primary} />
          ) : hasValidPreview ? (
            <Image
              testID={`${testID}-preview`}
              source={{ uri: value }}
              style={styles.previewImage}
              resizeMode="cover"
              onError={() => setImgError(true)}
            />
          ) : name ? (
            <View style={styles.initialsWrap}>
              <Text style={styles.initialsText}>{getInitials(name)}</Text>
            </View>
          ) : (
            <View style={styles.placeholderWrap}>
              <Ionicons name="camera-outline" size={24} color={theme.colors.textDim} />
              <Text style={[styles.placeholderText, { color: theme.colors.textDim }]}>
                No Photo
              </Text>
            </View>
          )}
        </View>

        <View style={styles.controlsCol}>
          <View style={styles.buttonRow}>
            <TouchableOpacity
              testID={`${testID}-camera-btn`}
              onPress={handleCamera}
              disabled={disabled || loading}
              activeOpacity={0.75}
              style={[
                styles.actionBtn,
                {
                  backgroundColor: colors.primaryMuted,
                  borderColor: 'rgba(32, 178, 170, 0.35)',
                  opacity: disabled || loading ? 0.5 : 1,
                },
              ]}
            >
              <Ionicons name="camera-outline" size={16} color={colors.primary} />
              <Text style={[styles.actionBtnText, { color: colors.primary }]}>Camera</Text>
            </TouchableOpacity>

            <TouchableOpacity
              testID={`${testID}-gallery-btn`}
              onPress={handleGallery}
              disabled={disabled || loading}
              activeOpacity={0.75}
              style={[
                styles.actionBtn,
                {
                  backgroundColor: theme.colors.surfaceElevated,
                  borderColor: theme.colors.border,
                  opacity: disabled || loading ? 0.5 : 1,
                },
              ]}
            >
              <Ionicons name="images-outline" size={16} color={theme.colors.text} />
              <Text style={[styles.actionBtnText, { color: theme.colors.text }]}>Gallery</Text>
            </TouchableOpacity>
          </View>

          {value ? (
            <TouchableOpacity
              testID={`${testID}-remove-btn`}
              onPress={handleRemove}
              disabled={disabled || loading}
              activeOpacity={0.75}
              style={[
                styles.removeBtn,
                {
                  backgroundColor: colors.dangerBg,
                  borderColor: 'rgba(239, 68, 68, 0.3)',
                  opacity: disabled || loading ? 0.5 : 1,
                },
              ]}
            >
              <Ionicons name="trash-outline" size={14} color={colors.danger} />
              <Text style={[styles.removeBtnText, { color: colors.danger }]}>Remove Photo</Text>
            </TouchableOpacity>
          ) : (
            <Text style={[styles.hintText, { color: theme.colors.textDim }]}>
              JPG, PNG or WebP (compressed)
            </Text>
          )}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    marginBottom: 16,
    width: '100%',
  },
  label: {
    fontSize: 13,
    fontWeight: '600',
    marginBottom: 6,
    letterSpacing: 0.1,
  },
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 12,
    borderWidth: 1.2,
    padding: 12,
    gap: 12,
  },
  previewBox: {
    width: 72,
    height: 92,
    borderRadius: 10,
    borderWidth: 1,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  previewImage: {
    width: '100%',
    height: '100%',
  },
  initialsWrap: {
    width: '100%',
    height: '100%',
    backgroundColor: `${colors.primary}20`,
    alignItems: 'center',
    justifyContent: 'center',
  },
  initialsText: {
    fontSize: 22,
    fontWeight: '800',
    color: colors.primary,
  },
  placeholderWrap: {
    alignItems: 'center',
    justifyContent: 'center',
    padding: 4,
  },
  placeholderText: {
    fontSize: 10,
    fontWeight: '600',
    marginTop: 4,
    textAlign: 'center',
  },
  controlsCol: {
    flex: 1,
    gap: 8,
  },
  buttonRow: {
    flexDirection: 'row',
    gap: 8,
  },
  actionBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 9,
    paddingHorizontal: 10,
    borderRadius: 10,
    borderWidth: 1,
    gap: 5,
  },
  actionBtnText: {
    fontSize: 12,
    fontWeight: '600',
  },
  removeBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 7,
    paddingHorizontal: 10,
    borderRadius: 10,
    borderWidth: 1,
    gap: 5,
  },
  removeBtnText: {
    fontSize: 12,
    fontWeight: '600',
  },
  hintText: {
    fontSize: 11,
  },
});
