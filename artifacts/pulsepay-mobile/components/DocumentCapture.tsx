import React, { useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Image } from 'expo-image';
import * as ImagePicker from 'expo-image-picker';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import {
  decodedByteLength,
  base64CharLength,
  scaledDimensions,
  withinProviderImageLimit,
  PSB_IMAGE_MAX_BASE64_CHARS,
  TIER2_COMPRESSION_LADDER,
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
 * ## The size limit is 9PSB's, and the picker alone cannot meet it
 *
 * 9PSB: *"if you are using Base64 to pass the image, the character length should not
 * exceed 100,000 characters."* That is ~75 KB per field.
 *
 * This screen used to ask the picker for `quality: 0.5` and reject anything over a
 * locally-invented 1.6 MB ceiling — about 21x the provider's real limit, so oversized
 * images were accepted here and would have been rejected by 9PSB. `expo-image-picker`
 * can set JPEG quality but cannot resize, and quality alone does not bound output
 * size: it controls how much detail is discarded, and the resulting byte count depends
 * on the photo. A 12 MP capture at quality 0.5 is still far too large.
 *
 * So the picker is now asked for the largest available source (`quality: 1`, no
 * base64), and `expo-image-manipulator` downscales and re-encodes down the shared
 * ladder until the measured character count fits. Most documents clear the first rung.
 *
 * Base64 is generated at save time rather than by the picker, because the string that
 * matters is the one produced by the *final* encode, not the original capture.
 */

/**
 * Downscale and re-encode until the base64 fits 9PSB's per-image character limit.
 *
 * Returns `null` when even the smallest rung overflows, so the caller can say so
 * instead of sending a request the provider will reject.
 */
async function compressToProviderLimit(
  uri: string,
  width: number,
  height: number,
): Promise<{ image: CapturedImage; attempts: number } | { image: null; smallestChars: number }> {
  const context = ImageManipulator.manipulate(uri);
  let smallestChars = Number.POSITIVE_INFINITY;

  for (let i = 0; i < TIER2_COMPRESSION_LADDER.length; i++) {
    const step = TIER2_COMPRESSION_LADDER[i]!;
    const target = scaledDimensions(width, height, step.maxEdge);

    // Reset to the original before each attempt, so resizes never compound — a
    // 440px image produced by resizing an already-720px one is visibly worse than
    // one resized from the source.
    context.reset().resize(target);
    const rendered = await context.renderAsync();
    const saved = await rendered.saveAsync({
      format: SaveFormat.JPEG,
      compress: step.quality,
      base64: true,
    });

    const base64 = saved.base64 ?? '';
    if (base64 && withinProviderImageLimit(base64)) {
      return {
        image: { uri: saved.uri, base64, bytes: decodedByteLength(base64) },
        attempts: i + 1,
      };
    }
    smallestChars = base64CharLength(base64);
  }

  return { image: null, smallestChars };
}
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

  const accept = async (asset: ImagePicker.ImagePickerAsset): Promise<void> => {
    if (!asset.uri) {
      Alert.alert(
        'Could not read that image',
        'Please try again, or choose a different photo.',
      );
      return;
    }

    try {
      const result = await compressToProviderLimit(
        asset.uri,
        asset.width ?? 0,
        asset.height ?? 0,
      );

      if (!result.image) {
        Alert.alert(
          'That photo is too detailed',
          `It could not be compressed under our provider's ${PSB_IMAGE_MAX_BASE64_CHARS.toLocaleString()}-character limit ` +
            `(smallest reached: ${result.smallestChars.toLocaleString()}). ` +
            'Please retake it more closely cropped, against a plainer background.',
        );
        return;
      }

      onChange(result.image);
    } catch {
      Alert.alert(
        'Could not process that image',
        'Please try again, or choose a different photo.',
      );
    }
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
        // No base64 and no compression here: the manipulator produces the final
        // encode, so this wants the best available source to downscale from.
        // Asking the picker to compress first would discard detail twice.
        quality: 1,
        ...(selfie ? { cameraType: ImagePicker.CameraType.front } : {}),
      });
      if (result.canceled || !result.assets?.length) return;
      await accept(result.assets[0]);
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
        // See the camera path: the manipulator does the compression.
        quality: 1,
        allowsMultipleSelection: false,
      });
      if (result.canceled || !result.assets?.length) return;
      await accept(result.assets[0]);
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
