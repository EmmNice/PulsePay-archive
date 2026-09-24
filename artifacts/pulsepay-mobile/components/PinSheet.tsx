import React, { useEffect } from 'react';
import { Modal, Pressable, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';

import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { usePinDigits } from '@/hooks/usePinDigits';
import { PinKeypad } from './PinKeypad';

export function PinSheet({
  visible,
  onDismiss,
  onComplete,
  label,
  subtitle,
  error,
  loading,
  attemptsLeft,
  cancelLabel = 'Cancel',
  testID,
}: {
  visible: boolean;
  onDismiss: () => void;
  onComplete: (pin: string) => void;
  label: string;
  subtitle?: string;
  error?: string;
  loading?: boolean;
  attemptsLeft?: number | null;
  cancelLabel?: string;
  testID?: string;
}) {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();

  const { pin, setPin, reset } = usePinDigits({ busy: loading, error });

  useEffect(() => {
    if (visible) reset();
  }, [visible, reset]);

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={onDismiss}
    >
      <View style={styles.overlay}>
        {}
        <Pressable style={styles.overlayFill} onPress={onDismiss} accessibilityLabel="Close" />

        <View
          style={[
            styles.sheet,
            {
              backgroundColor: colors.background,
              borderColor: colors.border,
              paddingBottom: bottomPad + 12,
            },
          ]}
          accessibilityViewIsModal
          testID={testID}
        >
          <View style={styles.grabberRow}>
            <View style={[styles.grabber, { backgroundColor: colors.border }]} />
          </View>

          <View style={[styles.lockTile, { backgroundColor: `${colors.primary}15` }]}>
            <Feather name="lock" size={17} color={colors.primary} />
          </View>

          <Text style={[styles.title, { color: colors.foreground }]}>{label}</Text>
          {subtitle ? (
            <Text style={[styles.subtitle, { color: colors.mutedForeground }]}>{subtitle}</Text>
          ) : null}

          <View style={styles.pad}>
            {}
            <PinKeypad
              value={pin}
              onChange={setPin}
              onComplete={onComplete}
              disabled={loading}
              error={error}
              testIDPrefix="pin-sheet"
            />
          </View>

          {typeof attemptsLeft === 'number' && attemptsLeft > 0 ? (
            <Text style={[styles.attempts, { color: colors.warning }]}>
              {attemptsLeft} {attemptsLeft === 1 ? 'attempt' : 'attempts'} left
            </Text>
          ) : null}

          <TouchableOpacity
            onPress={onDismiss}
            style={styles.cancel}
            accessibilityRole="button"
            disabled={loading}
            testID="pin-sheet-cancel"
          >
            <Text style={[styles.cancelText, { color: colors.mutedForeground }]}>{cancelLabel}</Text>
          </TouchableOpacity>

          <Text style={[styles.reassurance, { color: colors.mutedForeground }]}>
            PulsePay will never ask for your PIN by call, SMS or email.
          </Text>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.45)' },
  overlayFill: { flex: 1 },
  sheet: {
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 20,
    paddingTop: 8,
    alignItems: 'center',
  },
  grabberRow: { alignItems: 'center', paddingBottom: 12 },
  grabber: { width: 38, height: 4, borderRadius: 2 },
  lockTile: {
    width: 40,
    height: 40,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 10,
  },
  title: {
    fontFamily: 'Outfit_600SemiBold',
    fontSize: 16.5,
    textAlign: 'center',
    paddingHorizontal: 8,
  },
  subtitle: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 13,
    lineHeight: 19,
    textAlign: 'center',
    marginTop: 4,
    paddingHorizontal: 8,
  },
  pad: { alignSelf: 'stretch', marginTop: 14 },
  attempts: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5, marginTop: 6 },
  cancel: { paddingVertical: 14, alignItems: 'center', alignSelf: 'stretch' },
  cancelText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14.5 },
  reassurance: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 11.5,
    textAlign: 'center',
    paddingBottom: 4,
  },
});
