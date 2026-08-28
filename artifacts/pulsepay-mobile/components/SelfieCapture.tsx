import React, { useState } from 'react';
import { Alert, Image, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { Button } from '@/components/Button';

/**
 * Selfie capture for identity verification.
 *
 * Deliberately camera-only — `launchCameraAsync`, never the photo library. The
 * whole value of a selfie check is that the photo was taken now, by the person
 * holding the phone; allowing a gallery pick would let anyone submit a saved
 * photograph of somebody else and defeat the check entirely.
 *
 * The image is requested as base64 because both consuming endpoints take it inside
 * a JSON body rather than as multipart. Quality is capped at 0.6 and the longest
 * edge is bounded by the camera preset: an uncompressed modern phone photo is
 * several megabytes, and base64 inflates it by a third again, which is a slow
 * upload on Nigerian mobile data for no gain in match accuracy.
 */
export function SelfieCapture({
  value,
  onCapture,
  onClear,
  label = 'Take a selfie',
  hint,
}: {
  /** The captured image as a base64 string, without a data URI prefix. */
  value: string | null;
  onCapture: (base64: string, uri: string) => void;
  onClear: () => void;
  label?: string;
  hint?: string;
}) {
  const colors = useColors();
  const [previewUri, setPreviewUri] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const capture = async () => {
    setBusy(true);
    try {
      const permission = await ImagePicker.requestCameraPermissionsAsync();
      if (!permission.granted) {
        Alert.alert(
          'Camera access needed',
          'PulsePay needs your camera to check that it is really you. You can enable it in Settings.',
        );
        return;
      }

      const result = await ImagePicker.launchCameraAsync({
        cameraType: ImagePicker.CameraType.front,
        quality: 0.6,
        base64: true,
        // No cropping UI: a cropped selfie loses the face margin the matcher needs.
        allowsEditing: false,
      });

      if (result.canceled || !result.assets?.length) return;

      const asset = result.assets[0];
      if (!asset.base64) {
        Alert.alert(
          'We could not read that photo',
          'Please try taking the selfie again.',
        );
        return;
      }

      setPreviewUri(asset.uri);
      onCapture(asset.base64, asset.uri);
    } finally {
      setBusy(false);
    }
  };

  if (value && previewUri) {
    return (
      <View style={styles.wrap}>
        <View
          style={[
            styles.previewRow,
            {
              backgroundColor: colors.card,
              borderColor: colors.border,
              borderRadius: colors.radius,
            },
          ]}
        >
          <Image source={{ uri: previewUri }} style={styles.thumb} />
          <View style={styles.previewBody}>
            <Text style={[styles.previewTitle, { color: colors.foreground }]}>
              Selfie ready
            </Text>
            <Text style={[styles.previewHint, { color: colors.mutedForeground }]}>
              Make sure your whole face is visible and in focus.
            </Text>
          </View>
          <TouchableOpacity
            onPress={() => {
              setPreviewUri(null);
              onClear();
            }}
            hitSlop={10}
            accessibilityRole="button"
            accessibilityLabel="Remove selfie"
          >
            <Feather name="x" size={18} color={colors.mutedForeground} />
          </TouchableOpacity>
        </View>
        <Button title="Retake" variant="ghost" size="sm" onPress={capture} />
      </View>
    );
  }

  return (
    <View style={styles.wrap}>
      <Button
        title={label}
        variant="outline"
        icon={<Feather name="camera" size={16} color={colors.primary} />}
        onPress={capture}
        loading={busy}
      />
      {hint ? (
        <Text style={[styles.hint, { color: colors.mutedForeground }]}>{hint}</Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { gap: 8 },
  previewRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  thumb: { width: 46, height: 46, borderRadius: 23, backgroundColor: '#0002' },
  previewBody: { flex: 1, gap: 2 },
  previewTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13.5 },
  previewHint: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 11.5,
    lineHeight: 16,
  },
  hint: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12,
    lineHeight: 18,
  },
});
