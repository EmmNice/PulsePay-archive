import { useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Button } from '@/components/Button';
import { FormInput } from '@/components/FormInput';
import { SelectField } from '@/components/SelectField';
import { DateField } from '@/components/DateField';
import { BUSINESS_TYPES, INDUSTRIAL_SECTORS, validateCompanyDetails } from '@/lib/business';
import { useBusinessDraft } from './_layout';

/**
 * Step 1 — the company.
 *
 * Every field here is one 9PSB mark mandatory on `corporates/submit`, except the
 * registration date. They used to be read from the ADMIN's request body at
 * submission time with `?? ""` fallbacks, so an admin who did not retype them sent
 * empty strings for mandatory fields — and 9PSB answer that with a generic
 * "Validation failed" naming nothing. Asking the business owner, who is the only
 * person who actually knows their own switchboard number and sector, is the fix.
 */
export default function BusinessDetailsScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { draft, update } = useBusinessDraft();
  const [error, setError] = useState<{ field: string; message: string } | null>(null);

  const errFor = (field: string) => (error?.field === field ? error.message : undefined);

  const onContinue = () => {
    const problem = validateCompanyDetails(draft);
    setError(problem);
    if (!problem) router.push('/business/directors');
  };

  return (
    <View style={[styles.screen, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Your business" subtitle="Step 1 of 3 · Company details" />

      <ScrollView
        contentContainerStyle={[styles.body, { paddingBottom: insets.bottom + 32 }]}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <FormInput
            label="Registered business name"
            value={draft.businessName}
            onChangeText={(businessName) => update({ businessName })}
            placeholder="As it appears on your CAC certificate"
            autoCapitalize="words"
            error={errFor('businessName')}
          />
          <FormInput
            label="CAC registration number"
            value={draft.registrationNumber}
            onChangeText={(registrationNumber) => update({ registrationNumber })}
            placeholder="RC or BN number"
            autoCapitalize="characters"
            error={errFor('registrationNumber')}
          />
          <FormInput
            label="Tax Identification Number (TIN)"
            value={draft.tin}
            onChangeText={(tin) => update({ tin })}
            placeholder="Issued by FIRS"
            keyboardType="numbers-and-punctuation"
            error={errFor('tin')}
          />
          <SelectField
            label="Business type"
            value={draft.businessType}
            options={BUSINESS_TYPES.map((b) => ({ value: b.value, label: b.label }))}
            onChange={(businessType) => update({ businessType })}
            error={errFor('businessType')}
          />
          <SelectField
            label="Industry"
            value={draft.industrialSector}
            options={INDUSTRIAL_SECTORS.map((s) => ({ value: s, label: s }))}
            onChange={(industrialSector) => update({ industrialSector })}
            error={errFor('industrialSector')}
          />
          <DateField
            label="Registration date (optional)"
            value={draft.incorporationDate}
            max={new Date().toISOString().slice(0, 10)}
            onChange={(incorporationDate) => update({ incorporationDate })}
          />
          {errFor('incorporationDate') ? (
            <Text style={[styles.error, { color: colors.destructive }]}>{errFor('incorporationDate')}</Text>
          ) : null}
        </View>

        <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <Text style={[styles.sectionLabel, { color: colors.mutedForeground }]}>How we reach the business</Text>
          <FormInput
            label="Business address"
            value={draft.businessAddress}
            onChangeText={(businessAddress) => update({ businessAddress })}
            placeholder="Street, city, state"
            error={errFor('businessAddress')}
          />
          <FormInput
            label="Business email"
            value={draft.businessEmail}
            onChangeText={(businessEmail) => update({ businessEmail })}
            placeholder="accounts@yourbusiness.com"
            keyboardType="email-address"
            autoCapitalize="none"
            error={errFor('businessEmail')}
          />
          <FormInput
            label="Business phone"
            value={draft.businessPhone}
            onChangeText={(businessPhone) => update({ businessPhone })}
            placeholder="0801 234 5678"
            keyboardType="phone-pad"
            error={errFor('businessPhone')}
          />
        </View>

        <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <Text style={[styles.sectionLabel, { color: colors.mutedForeground }]}>Contact person</Text>
          <Text style={[styles.hint, { color: colors.mutedForeground }]}>
            Who your bank should speak to about this account.
          </Text>
          <FormInput
            label="First name"
            value={draft.contactPersonFirstName}
            onChangeText={(contactPersonFirstName) => update({ contactPersonFirstName })}
            autoCapitalize="words"
            error={errFor('contactPerson')}
          />
          <FormInput
            label="Last name"
            value={draft.contactPersonLastName}
            onChangeText={(contactPersonLastName) => update({ contactPersonLastName })}
            autoCapitalize="words"
          />
        </View>

        <Button title="Continue to directors" onPress={onContinue} />

        <Text style={[styles.footnote, { color: colors.mutedForeground }]}>
          Nothing is submitted until you review it at the end. Your details are not saved to this phone.
        </Text>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  body: { paddingHorizontal: 20, paddingTop: 4, gap: 16 },
  card: {
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 18,
    gap: 14,
    overflow: 'hidden',
  },
  sectionLabel: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 11.5,
    letterSpacing: 0.6,
    textTransform: 'uppercase',
  },
  hint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, lineHeight: 18, marginTop: -6 },
  error: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5, marginTop: -6 },
  footnote: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 18, paddingHorizontal: 4 },
});
