import React from 'react';
import { Modal, Pressable, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';

import { useColors } from '@/hooks/useColors';

export type DialogTone = 'info' | 'success' | 'warning' | 'error';

export interface DialogAction {
  label: string;
  onPress?: () => void;
  destructive?: boolean;
  quiet?: boolean;
}

const ICONS: Record<DialogTone, keyof typeof Feather.glyphMap> = {
  info: 'info',
  success: 'check-circle',
  warning: 'alert-triangle',
  error: 'alert-circle',
};

export function AppDialog({
  visible,
  tone = 'info',
  title,
  message,
  actions,
  onDismiss,
  icon,
  dismissable = true,
}: {
  visible: boolean;
  tone?: DialogTone;
  title: string;
  message?: string | null;
  actions?: DialogAction[];
  onDismiss: () => void;
  /** Overrides the tone's icon — e.g. a face for a Face ID offer. */
  icon?: keyof typeof Feather.glyphMap;
  /** False: the Android back button and the backdrop do nothing; a button must be chosen. */
  dismissable?: boolean;
}) {
  const colors = useColors();
  const insets = useSafeAreaInsets();

  const accent =
    tone === 'success'
      ? colors.success
      : tone === 'warning'
        ? colors.warning
        : tone === 'error'
          ? colors.destructive
          : colors.primary;

  const resolved: DialogAction[] = actions?.length ? actions : [{ label: 'OK' }];

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={dismissable ? onDismiss : () => {}}
    >
      {}
      <Pressable
        style={styles.scrim}
        onPress={dismissable && resolved.length === 1 ? onDismiss : undefined}
        accessible={false}
      >
        <View style={styles.centre} pointerEvents="box-none">
          <View
            style={[
              styles.card,
              {
                backgroundColor: colors.background,
                borderColor: colors.border,
                marginBottom: insets.bottom,
              },
            ]}
            accessibilityViewIsModal
            accessibilityRole="alert"
          >
            <View style={[styles.iconWrap, { backgroundColor: `${accent}18` }]}>
              <Feather name={icon ?? ICONS[tone]} size={22} color={accent} />
            </View>

            <Text style={[styles.title, { color: colors.foreground }]}>{title}</Text>
            {message ? (
              <Text style={[styles.message, { color: colors.mutedForeground }]}>{message}</Text>
            ) : null}

            <View style={styles.actions}>
              {resolved.map((action, index) => {
                const isQuiet = action.quiet;
                const textColour = action.destructive
                  ? colors.destructive
                  : isQuiet
                    ? colors.mutedForeground
                    : colors.primaryForeground;
                return (
                  <TouchableOpacity
                    key={`${action.label}-${index}`}
                    onPress={() => {
                      onDismiss();
                      action.onPress?.();
                    }}
                    activeOpacity={0.85}
                    accessibilityRole="button"
                    style={[
                      styles.action,
                      isQuiet || action.destructive
                        ? { backgroundColor: 'transparent', borderColor: colors.border, borderWidth: 1.5 }
                        : { backgroundColor: colors.primaryFill },
                    ]}
                  >
                    <Text style={[styles.actionText, { color: textColour }]}>{action.label}</Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          </View>
        </View>
      </Pressable>
    </Modal>
  );
}

const styles = StyleSheet.create({
  scrim: { flex: 1, backgroundColor: 'rgba(0,0,0,0.55)' },
  centre: { flex: 1, justifyContent: 'center', paddingHorizontal: 24 },
  card: {
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 22,
    gap: 10,
    alignItems: 'center',
  },
  iconWrap: {
    width: 46,
    height: 46,
    borderRadius: 23,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 2,
  },
  title: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 17, textAlign: 'center' },
  message: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 13.5,
    lineHeight: 20,
    textAlign: 'center',
  },
  actions: { alignSelf: 'stretch', gap: 8, marginTop: 8 },
  action: { height: 48, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  actionText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
});
