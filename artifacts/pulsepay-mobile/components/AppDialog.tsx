import React from 'react';
import { Modal, Pressable, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';

import { useColors } from '@/hooks/useColors';

/**
 * An in-app dialog, replacing `Alert.alert`.
 *
 * ## Why not the native alert
 *
 * `Alert.alert` renders the OPERATING SYSTEM's dialog. On Android that is a grey
 * Material box with a bare title, blue capitalised buttons and no relationship to
 * anything else on screen — the customer reported one reading "Error / Please update the
 * PulsePay app to view your full card details / OK" and said, correctly, that it does not
 * look like part of the app. It also cannot carry a tone, an icon, or the app's own
 * typography, and it renders identically whether the message is a confirmation, a
 * warning or a failure.
 *
 * The rest of the app already surfaces failures inline, through `Banner` and
 * `ErrorState` in StateViews.tsx. This is the missing third case: something that needs
 * acknowledgement or a decision before the screen moves on, which an inline banner
 * cannot do because it can be scrolled past.
 *
 * ## Deliberately not a drop-in replacement
 *
 * `Alert.alert(title, message, buttons)` is fire-and-forget from anywhere, including
 * inside a `catch`. This takes props, so the calling screen has to hold the dialog in
 * state — which is the point: a dialog is part of what the screen is currently showing,
 * and treating it as such is what stops two of them racing each other.
 */
export type DialogTone = 'info' | 'success' | 'warning' | 'error';

export interface DialogAction {
  label: string;
  onPress?: () => void;
  /** Draws the destructive treatment. The action still has to do the destroying. */
  destructive?: boolean;
  /** Renders as the quiet option. Use for "Not now" / "Cancel". */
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
}: {
  visible: boolean;
  tone?: DialogTone;
  title: string;
  message?: string | null;
  /** Defaults to a single "OK" that dismisses. */
  actions?: DialogAction[];
  onDismiss: () => void;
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
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onDismiss}>
      {/*
        The scrim dismisses only when there is a single acknowledging action. A dialog
        offering a real choice must not be answerable by a stray tap outside it.
      */}
      <Pressable
        style={styles.scrim}
        onPress={resolved.length === 1 ? onDismiss : undefined}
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
              <Feather name={ICONS[tone]} size={22} color={accent} />
            </View>

            <Text style={[styles.title, { color: colors.foreground }]}>{title}</Text>
            {message ? (
              <Text style={[styles.message, { color: colors.mutedForeground }]}>{message}</Text>
            ) : null}

            <View style={styles.actions}>
              {resolved.map((action) => {
                const isQuiet = action.quiet;
                const textColour = action.destructive
                  ? colors.destructive
                  : isQuiet
                    ? colors.mutedForeground
                    : colors.primaryForeground;
                return (
                  <TouchableOpacity
                    key={action.label}
                    onPress={() => {
                      // Dismiss first, so a handler that navigates does not leave a
                      // dialog mounted over the screen it navigated to.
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
  title: { fontFamily: 'Outfit_600SemiBold', fontSize: 17, textAlign: 'center' },
  message: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 13.5,
    lineHeight: 20,
    textAlign: 'center',
  },
  actions: { alignSelf: 'stretch', gap: 8, marginTop: 8 },
  action: { height: 48, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  actionText: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
});
