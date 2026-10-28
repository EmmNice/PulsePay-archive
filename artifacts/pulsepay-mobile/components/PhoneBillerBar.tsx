import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { ProviderMark } from '@/components/ProviderMark';
import { OptionSheet, type SheetOption } from '@/components/OptionSheet';
import { formatNgPhone } from '@/lib/recentRecipients';
import type { BillerKind } from '@/lib/providerBrands';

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
  billerId?: string | null;
  billerLabel?: string | null;
  billerKind?: BillerKind;
  billerOptions?: { id: string; label: string }[];
  onSelectBiller?: (id: string) => void;
  recents?: string[];
  detected?: boolean;
  placeholder?: string;
  label?: string;
  onPickContact?: (phone: string, name: string) => void;
}) {
  const colors = useColors();
  const [billerOpen, setBillerOpen] = useState(false);
  const [recentsOpen, setRecentsOpen] = useState(false);
  const [contactNote, setContactNote] = useState<string | null>(null);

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
        {}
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

        {}
        <TextInput
          value={value}
          onChangeText={onChangeText}
          placeholder={placeholder}
          placeholderTextColor={`${colors.mutedForeground}99`}
          keyboardType="phone-pad"
          style={[styles.input, { color: colors.foreground }]}
          maxLength={14}
          accessibilityLabel="Phone number"
          testID="phonebar-input"
        />

        {}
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

      {}
      {}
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
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 17,
    letterSpacing: 0.4,
    padding: 0,
  },
  rightActions: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  hint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, paddingHorizontal: 2 },
});
