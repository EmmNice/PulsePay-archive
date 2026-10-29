import React, { useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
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
import { appAlert } from '@/lib/appDialog';
import { withLockSuppressed } from '@/lib/lockSuppression';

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
  selfie?: boolean;
  error?: string;
}) {
  const colors = useColors();
  const [busy, setBusy] = useState(false);

  const accept = async (asset: ImagePicker.ImagePickerAsset): Promise<void> => {
    if (!asset.uri) {
      appAlert(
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
        appAlert(
          'That photo is too detailed',
          `It could not be compressed under our ${PSB_IMAGE_MAX_BASE64_CHARS.toLocaleString()}-character upload limit ` +
            `(smallest reached: ${result.smallestChars.toLocaleString()}). ` +
            'Please retake it more closely cropped, against a plainer background.',
        );
        return;
      }

      onChange(result.image);
    } catch {
      appAlert(
        'Could not process that image',
        'Please try again, or choose a different photo.',
      );
    }
  };

  const fromCamera = async () => {
    const permission = await ImagePicker.requestCameraPermissionsAsync();
    if (!permission.granted) {
      appAlert(
        'Camera access needed',
        `PulsePay needs your camera to capture ${label.toLowerCase()}. You can enable it in Settings.`,
      );
      return;
    }
    setBusy(true);
    try {
      const result = await withLockSuppressed(() => ImagePicker.launchCameraAsync({
        quality: 1,
        ...(selfie ? { cameraType: ImagePicker.CameraType.front } : {}),
      }));
      if (result.canceled || !result.assets?.length) return;
      await accept(result.assets[0]);
    } finally {
      setBusy(false);
    }
  };

  const fromLibrary = async () => {
    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) {
      appAlert(
        'Photo access needed',
        `PulsePay needs access to your photos so you can attach ${label.toLowerCase()}. You can enable it in Settings.`,
      );
      return;
    }
    setBusy(true);
    try {
      const result = await withLockSuppressed(() => ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        quality: 1,
        allowsMultipleSelection: false,
      }));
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
