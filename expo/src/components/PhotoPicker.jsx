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
  (name || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0])
    .join('')
    .slice(0, 2)
    .toUpperCase() || '';

/**
 * Compact passport-sized photo picker (112x144, >=70% of real passport photo size).
 * Tapping the box opens a minimal Camera / Gallery / Remove sheet — no button clutter.
 */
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

  const handlePress = () => {
    if (disabled || loading) return;
    const buttons = [
      { text: 'Take Photo', onPress: handleCamera },
      { text: 'Choose from Gallery', onPress: handleGallery },
    ];
    if (value) {
      buttons.push({ text: 'Remove Photo', style: 'destructive', onPress: handleRemove });
    }
    buttons.push({ text: 'Cancel', style: 'cancel' });
    Alert.alert('Add Photo', 'Select a photo source', buttons);
  };

  const hasValidPreview = Boolean(value && !imgError);
  const initials = getInitials(name);

  return (
    <View testID={testID} style={styles.container}>
      {label ? (
        <Text style={[styles.label, { color: theme.colors.text }]}>{label}</Text>
      ) : null}

      <TouchableOpacity
        testID={`${testID}-box`}
        onPress={handlePress}
        disabled={disabled || loading}
        activeOpacity={0.8}
        style={[
          styles.previewBox,
          {
            borderColor: theme.colors.border,
            opacity: disabled ? 0.6 : 1,
          },
        ]}
      >
        {loading ? (
          <View style={[styles.emptyWrap, { backgroundColor: theme.colors.surfaceElevated }]}>
            <ActivityIndicator size="small" color={colors.primary} />
          </View>
        ) : hasValidPreview ? (
          <Image
            testID={`${testID}-preview`}
            source={{ uri: value }}
            style={styles.previewImage}
            resizeMode="cover"
            onError={() => setImgError(true)}
          />
        ) : (
          <View
            style={[
              styles.emptyWrap,
              {
                backgroundColor: theme.dark ? '#27272a' : '#e4e4e7',
              },
            ]}
          >
            {initials ? (
              <Text
                style={[
                  styles.initialsText,
                  {
                    color: theme.dark
                      ? 'rgba(255, 255, 255, 0.16)'
                      : 'rgba(255, 255, 255, 0.9)',
                  },
                ]}
              >
                {initials}
              </Text>
            ) : (
              <Ionicons
                name="camera-outline"
                size={28}
                color={theme.dark ? '#a1a1aa' : 'rgba(24, 24, 27, 0.6)'}
              />
            )}
            <View
              style={[
                styles.emptyOverlay,
                {
                  backgroundColor: theme.dark
                    ? 'rgba(63, 63, 70, 0.45)'
                    : 'rgba(255, 255, 255, 0.22)',
                },
              ]}
            >
              <Text
                style={[
                  styles.overlayTitle,
                  { color: theme.dark ? '#f4f4f5' : '#18181b' },
                ]}
              >
                Add Photo
              </Text>
            </View>
          </View>
        )}
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    marginBottom: 12,
    alignSelf: 'flex-start',
  },
  label: {
    fontSize: 13,
    fontWeight: '600',
    marginBottom: 6,
    letterSpacing: 0.1,
  },
  previewBox: {
    width: 114,
    height: 146,
    borderRadius: 12,
    borderWidth: 1,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  previewImage: {
    width: '100%',
    height: '100%',
  },
  emptyWrap: {
    width: '100%',
    height: '100%',
    alignItems: 'center',
    justifyContent: 'center',
  },
  initialsText: {
    fontSize: 44,
    fontWeight: '700',
    color: 'rgba(255, 255, 255, 0.9)',
  },
  emptyOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(255, 255, 255, 0.2)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  overlayTitle: {
    fontSize: 13,
    fontWeight: '600',
    color: '#18181b',
  },
});
