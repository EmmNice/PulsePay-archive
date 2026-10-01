import { useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useColors } from '@/hooks/useColors';
import { api, ApiError } from '@/lib/api';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Button } from '@/components/Button';
import { BUSINESS_TYPES, directorName, validateDraft } from '@/lib/business';
import { useBusinessDraft } from './_layout';
import { appAlert } from '@/lib/appDialog';

export default function BusinessReviewScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();
  const { draft, reset } = useBusinessDraft();
  const [error, setError] = useState<string | null>(null);

  const submit = useMutation({
    mutationFn: () =>
      api.post('/api/business/verification', {
        businessName: draft.businessName,
        registrationNumber: draft.registrationNumber,
        tin: draft.tin,
        businessType: draft.businessType,
        incorporationDate: draft.incorporationDate || undefined,
        businessAddress: draft.businessAddress,
        businessEmail: draft.businessEmail,
        businessPhone: draft.businessPhone,
        industrialSector: draft.industrialSector,
        contactPersonFirstName: draft.contactPersonFirstName,
        contactPersonLastName: draft.contactPersonLastName,
        directors: draft.directors.map((d) => ({
          firstName: d.firstName,
          lastName: d.lastName,
          otherNames: d.otherNames || undefined,
          address: d.address,
          gender: d.gender,
          dateOfBirth: d.dateOfBirth,
          email: d.email,
          phoneNo: d.phoneNo,
          bankVerificationNumber: d.bankVerificationNumber,
          role: d.role || undefined,
        })),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['business-verification'] });
      reset();
      router.replace('/business/success');
    },
    onError: (e: unknown) => {
      const message = e instanceof ApiError ? e.message : 'Something went wrong. Please try again.';
      setError(message);
      if (e instanceof ApiError && e.status === 409) {
        appAlert('Nothing to submit', message, [
          { text: 'OK', onPress: () => router.replace('/business') },
        ]);
      }
    },
  });

  const onSubmit = () => {
    const problem = validateDraft(draft);
    if (problem) {
      setError(problem.message);
      return;
    }
    setError(null);
    submit.mutate();
  };

  const typeLabel = BUSINESS_TYPES.find((b) => b.value === draft.businessType)?.label ?? draft.businessType;

  return (
    <View style={[styles.screen, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Review" subtitle="Step 3 of 3 · Check before submitting" />

      <ScrollView
        contentContainerStyle={[styles.body, { paddingBottom: insets.bottom + 32 }]}
        showsVerticalScrollIndicator={false}
      >
        <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <Text style={[styles.sectionLabel, { color: colors.mutedForeground }]}>Business</Text>
          <Row label="Name" value={draft.businessName} colors={colors} />
          <Row label="CAC number" value={draft.registrationNumber} colors={colors} />
          <Row label="TIN" value={draft.tin} colors={colors} />
          <Row label="Type" value={typeLabel} colors={colors} />
          <Row label="Industry" value={draft.industrialSector} colors={colors} />
          {draft.incorporationDate ? (
            <Row label="Registered" value={draft.incorporationDate} colors={colors} />
          ) : null}
          <Row label="Address" value={draft.businessAddress} colors={colors} />
          <Row label="Email" value={draft.businessEmail} colors={colors} />
          <Row label="Phone" value={draft.businessPhone} colors={colors} />
          <Row
            label="Contact"
            value={`${draft.contactPersonFirstName} ${draft.contactPersonLastName}`.trim()}
            colors={colors}
            last
          />
        </View>

        <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <Text style={[styles.sectionLabel, { color: colors.mutedForeground }]}>
            Directors ({draft.directors.length})
          </Text>
          {draft.directors.map((d, i) => (
            <View
              key={`${d.bankVerificationNumber}-${i}`}
              style={[
                styles.row,
                i === draft.directors.length - 1
                  ? null
                  : { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
              ]}
            >
              <View style={styles.flex}>
                <Text style={[styles.rowTitle, { color: colors.foreground }]}>{directorName(d)}</Text>
                <Text style={[styles.rowSub, { color: colors.mutedForeground }]}>
                  {d.role ? `${d.role} · ` : ''}
                  {}
                  BVN •••••••{d.bankVerificationNumber.replace(/\D/g, '').slice(-4)} · {d.email}
                </Text>
              </View>
            </View>
          ))}
        </View>

        {error ? (
          <View style={[styles.errorCard, { backgroundColor: `${colors.destructive}12`, borderColor: colors.destructive }]}>
            <Text style={[styles.errorText, { color: colors.destructive }]}>{error}</Text>
          </View>
        ) : null}

        <Button title="Submit for verification" loading={submit.isPending} onPress={onSubmit} />

        <Text style={[styles.footnote, { color: colors.mutedForeground }]}>
          Our compliance team reviews this and emails you the outcome, usually within 1–2 business days. Submitting
          does not change your limits — approval does.
        </Text>
      </ScrollView>
    </View>
  );
}

function Row({ label, value, colors, last }: { label: string; value: string; colors: any; last?: boolean }) {
  return (
    <View
      style={[
        styles.detailRow,
        last ? null : { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
      ]}
    >
      <Text style={[styles.detailLabel, { color: colors.mutedForeground }]}>{label}</Text>
      <Text style={[styles.detailValue, { color: colors.foreground }]}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  body: { paddingHorizontal: 20, paddingTop: 4, gap: 16 },
  flex: { flex: 1 },
  card: {
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 18,
    gap: 2,
    overflow: 'hidden',
  },
  sectionLabel: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 11.5,
    letterSpacing: 0.6,
    textTransform: 'uppercase',
    marginBottom: 8,
  },
  detailRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 16, paddingVertical: 11 },
  detailLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  detailValue: {
    fontFamily: 'PlusJakartaSans_500Medium',
    fontSize: 13.5,
    flexShrink: 1,
    textAlign: 'right',
    maxWidth: '62%',
  },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 13 },
  rowTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  rowSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, marginTop: 2 },
  errorCard: { borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, padding: 14 },
  errorText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, lineHeight: 19 },
  footnote: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 18, paddingHorizontal: 4 },
});
