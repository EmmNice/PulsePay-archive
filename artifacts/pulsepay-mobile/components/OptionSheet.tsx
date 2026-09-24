import React from 'react';
import { Modal, Pressable, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';

import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';

export interface SheetOption {
  key: string;
  icon: keyof typeof Feather.glyphMap;
  label: string;
  description?: string;
  destructive?: boolean;
  onPress: () => void;
}

export function OptionSheet({
  visible,
  onDismiss,
  title,
  subtitle,
  options,
  cancelLabel = 'Cancel',
  testID,
}: {
  visible: boolean;
  onDismiss: () => void;
  title: string;
  subtitle?: string;
  options: SheetOption[];
  cancelLabel?: string;
  testID?: string;
}) {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();

  const choose = (option: SheetOption) => {
    onDismiss();
    setTimeout(() => option.onPress(), 220);
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onDismiss}>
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

          <Text style={[styles.title, { color: colors.foreground }]}>{title}</Text>
          {subtitle ? (
            <Text style={[styles.subtitle, { color: colors.mutedForeground }]}>{subtitle}</Text>
          ) : null}

          <View style={styles.options}>
            {options.map((option) => {
              const tint = option.destructive ? colors.destructive : colors.primary;
              return (
                <TouchableOpacity
                  key={option.key}
                  onPress={() => choose(option)}
                  activeOpacity={0.75}
                  accessibilityRole="button"
                  accessibilityLabel={`${option.label}${option.description ? `. ${option.description}` : ''}`}
                  testID={`option-${option.key}`}
                  style={[
                    styles.option,
                    { backgroundColor: colors.card, borderColor: colors.border },
                  ]}
                >
                  <View style={[styles.optionIcon, { backgroundColor: `${tint}18` }]}>
                    <Feather name={option.icon} size={18} color={tint} />
                  </View>
                  <View style={styles.optionText}>
                    <Text
                      style={[
                        styles.optionLabel,
                        { color: option.destructive ? colors.destructive : colors.foreground },
                      ]}
                    >
                      {option.label}
                    </Text>
                    {option.description ? (
                      <Text style={[styles.optionDesc, { color: colors.mutedForeground }]}>
                        {option.description}
                      </Text>
                    ) : null}
                  </View>
                  <Feather name="chevron-right" size={17} color={colors.mutedForeground} />
                </TouchableOpacity>
              );
            })}
          </View>

          <TouchableOpacity
            onPress={onDismiss}
            style={styles.cancel}
            accessibilityRole="button"
            testID="option-cancel"
          >
            <Text style={[styles.cancelText, { color: colors.mutedForeground }]}>{cancelLabel}</Text>
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.45)' },
  overlayFill: { ...StyleSheet.absoluteFillObject },
  sheet: {
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 20,
  },
  grabberRow: { alignItems: 'center', paddingTop: 10, paddingBottom: 10 },
  grabber: { width: 40, height: 4, borderRadius: 2 },
  title: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 19,
    letterSpacing: -0.3,
  },
  subtitle: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 13,
    lineHeight: 18.5,
    marginTop: 4,
  },
  options: { gap: 10, marginTop: 16 },
  option: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 13,
    paddingHorizontal: 14,
    paddingVertical: 13,
    borderRadius: 16,
    borderWidth: StyleSheet.hairlineWidth,
  },
  optionIcon: {
    width: 38,
    height: 38,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  optionText: { flex: 1, gap: 2 },
  optionLabel: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 14.5,
  },
  optionDesc: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12,
    lineHeight: 16.5,
  },
  cancel: { alignItems: 'center', paddingVertical: 15, marginTop: 4 },
  cancelText: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 14,
  },
});
