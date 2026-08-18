import React, { useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Image } from 'expo-image';
import * as ImagePicker from 'expo-image-picker';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import {
  decodedByteLength,
  TIER2_IMAGE_MAX_BYTES,
  type CapturedImage,
} from '@/lib/kycTier2';

/**
 * Capture one KYC document as base64.
 *
 * ## Why base64 and not a file upload
 *
 * 9PSB's `wallet_upgrade` (§6a) takes the images inline as base64 strings — see
 * `WalletUpgradeParams` in the api-server, where `userPhoto`, `idCardFront`,
 * `idCardBack`, `customerSignature` and `utilityBill` are each marked `// base64`.
 * So the app asks `expo-image-picker` for base64 directly (`base64: true`) rather
 * than holding a file handle it would then have to read and encode itself. That
 * also avoids adding a filesystem module purely to do what the picker already
 * does.
 *
 * ## Quality is deliberately low
 *
 * `quality: 0.5` plus the per-image ceiling in `lib/kycTier2.ts` keeps five images
 * inside one 12 MB JSON body. A document photo needs to be legible, not archival,
 * and an oversized capture fails at the gateway — which reads to the customer as
 * "verification is broken" rather than "that photo was too big".
 */
export function DocumentCapture({
  label,
  help,
  value,
  onChange,
  selfie = false,
  error,
}: {
  label: string;
  help: string;
  value?: CapturedImage;
  onChange: (image: CapturedImage | undefined) => void;
  /** Opens the front camera, for the customer's own photo. */
  selfie?: boolean;
  error?: string;
}) {
  const colors = useColors();
  const [busy, setBusy] = useState(false);

  const accept = (asset: ImagePicker.ImagePickerAsset): void => {
    if (!asset.base64) {
      Alert.alert(
        'Could not read that image',
        'Please try again, or choose a different photo.',
      );
      return;
    }
    const bytes = decodedByteLength(asset.base64);
    if (bytes > TIER2_IMAGE_MAX_BYTES) {
      Alert.alert(
        'That photo is too large',
        'Please retake it a little further back, or pick a smaller image.',
      );
      return;
    }
    onChange({ uri: asset.uri, base64: asset.base64, bytes });
  };

  const fromCamera = async () => {
    const permission = await ImagePicker.requestCameraPermissionsAsync();
    if (!permission.granted) {
      Alert.alert(
        'Camera access needed',
        `PulsePay needs your camera to capture ${label.toLowerCase()}. You can enable it in Settings.`,
      );
      return;
    }
    setBusy(true);
    try {
      const result = await ImagePicker.launchCameraAsync({
        // base64 comes back on the asset, which is the shape 9PSB wants.
        base64: true,
        quality: 0.5,
        ...(selfie ? { cameraType: ImagePicker.CameraType.front } : {}),
      });
      if (result.canceled || !result.assets?.length) return;
      accept(result.assets[0]);
    } finally {
      setBusy(false);
    }
  };

  const fromLibrary = async () => {
    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) {
      Alert.alert(
        'Photo access needed',
        `PulsePay needs access to your photos so you can attach ${label.toLowerCase()}. You can enable it in Settings.`,
      );
      return;
    }
    setBusy(true);
    try {
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        base64: true,
        quality: 0.5,
        allowsMultipleSelection: false,
      });
      if (result.canceled || !result.assets?.length) return;
      accept(result.assets[0]);
    } finally {
      setBusy(false);
    }
  };

  const borderColor = error ? colors.destructive : value ? colors.success : colors.border;

  return (
    <View
      style={[
        styles.card,
        { backgroundColor: colors.card, borderColor, borderRadius: colors.radius },
      ]}
    >
      <View style={styles.headerRow}>
        <View
          style={[
            styles.icon,
            { backgroundColor: value ? `${colors.success}18` : colors.muted },
          ]}
        >
          <Feather
            name={value ? 'check' : selfie ? 'user' : 'file-text'}
            size={16}
            color={value ? colors.success : colors.mutedForeground}
          />
        </View>
        <View style={styles.headerText}>
          <Text style={[styles.label, { color: colors.foreground }]}>{label}</Text>
          <Text style={[styles.help, { color: colors.mutedForeground }]}>
            {value ? `Attached · ${Math.round(value.bytes / 1024)} KB` : help}
          </Text>
        </View>
        {value ? (
          <TouchableOpacity
            onPress={() => onChange(undefined)}
            hitSlop={10}
            accessibilityRole="button"
            accessibilityLabel={`Remove ${label}`}
          >
            <Feather name="x" size={18} color={colors.mutedForeground} />
          </TouchableOpacity>
        ) : null}
      </View>

      {value ? (
        <Image source={{ uri: value.uri }} style={styles.preview} contentFit="cover" />
      ) : null}

      <View style={styles.actions}>
        <TouchableOpacity
          style={[styles.action, { borderColor: colors.border }]}
          onPress={fromCamera}
          disabled={busy}
          accessibilityRole="button"
        >
          {busy ? (
            <ActivityIndicator size="small" color={colors.primary} />
          ) : (
            <Feather name="camera" size={15} color={colors.foreground} />
          )}
          <Text style={[styles.actionText, { color: colors.foreground }]}>
            {value ? 'Retake' : 'Take photo'}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.action, { borderColor: colors.border }]}
          onPress={fromLibrary}
          disabled={busy}
          accessibilityRole="button"
        >
          <Feather name="image" size={15} color={colors.foreground} />
          <Text style={[styles.actionText, { color: colors.foreground }]}>Upload</Text>
        </TouchableOpacity>
      </View>

      {error ? (
        <Text style={[styles.error, { color: colors.destructive }]}>{error}</Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1.5, padding: 14, gap: 12 },
  headerRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 12 },
  icon: { width: 34, height: 34, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  headerText: { flex: 1, gap: 2 },
  label: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14.5 },
  help: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 17 },
  preview: { width: '100%', height: 150, borderRadius: 10 },
  actions: { flexDirection: 'row', gap: 10 },
  action: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    paddingVertical: 10,
  },
  actionText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  error: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12 },
});
