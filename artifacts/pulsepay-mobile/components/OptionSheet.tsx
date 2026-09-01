import React from 'react';
import { Modal, Pressable, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Feather } from '@expo/vector-icons';

import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * A branded bottom sheet for "which one?".
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## Why this exists
 *
 * `Alert.alert` with three buttons is the platform's dialog, not PulsePay's. On Android it
 * renders a grey slab with system-teal capitalised text — `CANCEL`, `IMAGE (PNG)`,
 * `PDF DOCUMENT` — in a typeface and colour the app never uses anywhere else. It was the
 * receipt format chooser, and on the screen where somebody is saving proof of a payment it
 * looked like a different application had taken over.
 *
 * The specific criticism was right: it does not look like PulsePay. A dialog is not a detail —
 * it is a full-width interruption, and on a banking app an interruption that looks foreign is
 * exactly where confidence leaks.
 *
 * ## Why a primitive rather than one bespoke sheet
 *
 * There are seven `Alert.alert` calls in the app that present a real choice. Writing a
 * one-off for the receipt would fix the screen that was complained about and leave six
 * others to be discovered one at a time. This is the shape all seven need: a title, an
 * optional line of context, and options that can each carry an icon and a description
 * because "PDF document" alone does not tell anybody which one to pick.
 *
 * Only the receipt is migrated in this change. A primitive nobody is forced to adopt is
 * still better than six more bespoke sheets, and migrating the rest is a separate,
 * reviewable step rather than a sprawling one.
 *
 * ## Behaviour worth stating
 *
 * Options close the sheet BEFORE running their action. On iOS a `Modal` presented from
 * inside a dismissing `Modal` is dropped silently, and the receipt options open the OS share
 * sheet — so running the action first would produce a tap that visibly did nothing. The
 * dismissal is handed to the caller and the action runs after it.
 */

export interface SheetOption {
  /** Stable key, also used as the testID suffix. */
  key: string;
  icon: keyof typeof Feather.glyphMap;
  label: string;
  /** One line saying what picking this actually gets you. */
  description?: string;
  /** Renders in the destructive colour, for an option that removes something. */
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
    /*
     * Dismiss first, then act, on the next tick.
     *
     * Several of these actions open another modal — the OS share sheet for a receipt, a
     * confirmation elsewhere. iOS silently drops a modal presented while another is still
     * dismissing, which shows up as a button that does nothing at all. Deferring by a frame
     * is what makes "tap PDF and the share sheet appears" reliable.
     */
    onDismiss();
    setTimeout(() => option.onPress(), 220);
  };

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onDismiss}>
      <View style={styles.overlay}>
        {/* Tapping the dimmed area closes it, which is the gesture people try first. */}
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
