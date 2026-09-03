import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { ProviderMark } from '@/components/ProviderMark';
import { OptionSheet, type SheetOption } from '@/components/OptionSheet';
import { formatNgPhone } from '@/lib/recentRecipients';
import type { BillerKind } from '@/lib/providerBrands';

/**
 * One bar for "who is this for": the biller, the number, and the recent ones.
 *
 * ## What this replaces
 *
 * Three separate blocks stacked down the screen — a phone field, a wrapped grid of
 * recent-number pills, and a row of network cards — which between them took most of the
 * first viewport before the customer could see a single price. They also asked the same
 * question twice: the network was auto-detected from the number typed above, and then
 * offered again as four tiles.
 *
 * So it is one bar. The detected biller sits on the left as its own mark (recognisable
 * at a glance, and tappable to override when detection is wrong or the line has been
 * ported), the number is in the middle, and the recents live behind the chevron on the
 * right rather than occupying rows of their own.
 *
 * ## Why the override is a sheet and not an inline row of tiles
 *
 * Tiles are the layout being removed: four of them is a row, and a row is the thing
 * that pushed the plans off screen. A sheet costs one tap in the rare case detection is
 * wrong, and nothing at all in the common case where it is right.
 *
 * ## What is deliberately absent
 *
 * A contact-book button. `expo-contacts` is a NATIVE dependency, so adding it cannot
 * ship over the air — it needs a new binary. The right-hand affordance is the recents
 * chevron until then, and `onPickContact` is here so the button can be added in one
 * place when a native build is next cut.
 */
export function PhoneBillerBar({
  value,
  onChangeText,
  billerId,
  billerLabel,
  billerKind = 'network',
  billerOptions,
  onSelectBiller,
  recents,
  detected = false,
  placeholder = '08012345678',
  label,
  onPickContact,
}: {
  value: string;
  onChangeText: (text: string) => void;
  /** The detected or chosen biller. Null renders a neutral placeholder mark. */
  billerId?: string | null;
  billerLabel?: string | null;
  billerKind?: BillerKind;
  /** What the override sheet offers. Omit to make the mark non-interactive. */
  billerOptions?: { id: string; label: string }[];
  onSelectBiller?: (id: string) => void;
  /** Previously used numbers, newest first. Omit to hide the chevron. */
  recents?: string[];
  /** True when the biller came from the number rather than from a tap. */
  detected?: boolean;
  placeholder?: string;
  label?: string;
  /**
   * Enables the contact-book button.
   *
   * Called with the chosen number already normalised to the 11-digit local form. Omit it
   * and no button is rendered — a screen that has no use for contacts should not be
   * asking for the permission.
   */
  onPickContact?: (phone: string, name: string) => void;
}) {
  const colors = useColors();
  const [billerOpen, setBillerOpen] = useState(false);
  const [recentsOpen, setRecentsOpen] = useState(false);
  const [contactNote, setContactNote] = useState<string | null>(null);

  /*
   * The contact picker.
   *
   * Every non-success outcome leaves the field exactly as it was and says at most one
   * short line: a denied permission and a cancelled picker are ordinary choices, not
   * errors, and the customer can still type the number. See lib/contactPicker.ts.
   */
  const chooseContact = async () => {
    setContactNote(null);
    const { pickContactPhone } = await import('@/lib/contactPicker');
    const outcome = await pickContactPhone();
    if (outcome.status === 'picked') {
      onChangeText(outcome.contact.phone);
      setContactNote(outcome.contact.name || null);
      return;
    }
    if (outcome.status === 'denied') {
      setContactNote('Contacts access is off. You can still type the number.');
      return;
    }
    if (outcome.status === 'unavailable') {
      setContactNote('Contacts are unavailable on this device.');
    }
    // 'cancelled' says nothing at all.
  };

  const canOverride = !!billerOptions?.length && !!onSelectBiller;
  const hasRecents = !!recents?.length;

  const billerSheetOptions: SheetOption[] = (billerOptions ?? []).map((b) => ({
    key: b.id,
    icon: 'smartphone',
    label: b.label,
    onPress: () => onSelectBiller?.(b.id),
  }));

  const recentOptions: SheetOption[] = (recents ?? []).map((phone) => ({
    key: phone,
    icon: 'clock',
    label: formatNgPhone(phone) || phone,
    onPress: () => onChangeText(phone),
  }));

  return (
    <View style={{ gap: 6 }}>
      {label ? <Text style={[styles.label, { color: colors.mutedForeground }]}>{label}</Text> : null}

      <View style={[styles.bar, { backgroundColor: colors.card, borderColor: colors.border }]}>
        {/* Left: the biller, tappable to override. */}
        <Pressable
          onPress={canOverride ? () => setBillerOpen(true) : undefined}
          style={styles.billerBtn}
          accessibilityRole={canOverride ? 'button' : undefined}
          accessibilityLabel={
            billerLabel
              ? `${billerLabel}${detected ? ', detected from the number' : ''}${canOverride ? '. Change' : ''}`
              : 'Choose a network'
          }
          testID="phonebar-biller"
        >
          {billerId ? (
            <ProviderMark id={billerId} kind={billerKind} size={34} />
          ) : (
            <View style={[styles.billerEmpty, { borderColor: colors.border }]}>
              <Feather name="help-circle" size={16} color={colors.mutedForeground} />
            </View>
          )}
          {canOverride ? (
            <Feather name="chevron-down" size={13} color={colors.mutedForeground} />
          ) : null}
        </Pressable>

        <View style={[styles.divider, { backgroundColor: colors.border }]} />

        {/* Centre: the number. */}
        <TextInput
          value={value}
          onChangeText={onChangeText}
          placeholder={placeholder}
          placeholderTextColor={colors.mutedForeground}
          keyboardType="phone-pad"
          style={[styles.input, { color: colors.foreground }]}
          maxLength={14}
          accessibilityLabel="Phone number"
          testID="phonebar-input"
        />

        {/* Right: recents, and the contact book once a native build allows it. */}
        <View style={styles.rightActions}>
          {value.length > 0 ? (
            <Pressable
              onPress={() => onChangeText('')}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel="Clear"
              testID="phonebar-clear"
            >
              <Feather name="x" size={17} color={colors.mutedForeground} />
            </Pressable>
          ) : null}
          {hasRecents ? (
            <Pressable
              onPress={() => setRecentsOpen(true)}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel="Recent numbers"
              testID="phonebar-recents"
            >
              <Feather name="chevron-down" size={19} color={colors.mutedForeground} />
            </Pressable>
          ) : null}
          {onPickContact ? (
            <Pressable
              onPress={() => void chooseContact()}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel="Choose from contacts"
              testID="phonebar-contacts"
            >
              <Feather name="users" size={18} color={colors.primary} />
            </Pressable>
          ) : null}
        </View>
      </View>

      {/*
        Says WHERE the biller came from, in one line under the bar.
        
        Detection is a guess made from a prefix, and a ported line makes it a wrong one.
        Naming it as detected — with the override one tap away on the mark — is what lets
        a customer notice and correct it before they pay.
      */}
      {/* Who the chosen contact was, or why the picker gave nothing. One line, never a modal. */}
      {contactNote ? (
        <Text style={[styles.hint, { color: colors.mutedForeground }]} testID="phonebar-contact-note">
          {contactNote}
        </Text>
      ) : null}

      {billerLabel ? (
        <Text style={[styles.hint, { color: colors.mutedForeground }]} testID="phonebar-hint">
          {billerLabel}
          {detected ? ' · detected from the number' : ''}
          {canOverride ? ' · tap the logo to change' : ''}
        </Text>
      ) : null}

      <OptionSheet
        visible={billerOpen}
        onDismiss={() => setBillerOpen(false)}
        title="Choose the network"
        subtitle="Pick the network this line is actually on. A ported number can be detected wrongly."
        options={billerSheetOptions}
        testID="phonebar-biller-sheet"
      />

      <OptionSheet
        visible={recentsOpen}
        onDismiss={() => setRecentsOpen(false)}
        title="Recent numbers"
        options={recentOptions}
        testID="phonebar-recents-sheet"
      />
    </View>
  );
}

const styles = StyleSheet.create({
  label: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5 },
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 16,
    paddingLeft: 10,
    paddingRight: 14,
    height: 60,
    gap: 10,
  },
  billerBtn: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  billerEmpty: {
    width: 34,
    height: 34,
    borderRadius: 10,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  divider: { width: StyleSheet.hairlineWidth, height: 30 },
  input: {
    flex: 1,
    fontFamily: 'Outfit_600SemiBold',
    fontSize: 17,
    letterSpacing: 0.4,
    padding: 0,
  },
  rightActions: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  hint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, paddingHorizontal: 2 },
});
