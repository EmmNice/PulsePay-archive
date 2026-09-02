import { ActivityIndicator, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useQuery } from '@tanstack/react-query';
import { useColors } from '@/hooks/useColors';
import { api } from '@/lib/api';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Button } from '@/components/Button';
import { statusCopy, missingRequiredDocuments, directorName } from '@/lib/business';

interface BusinessVerificationResponse {
  accountType: string;
  application: {
    id: number;
    businessName: string;
    registrationNumber: string;
    tin: string | null;
    status: string;
    reviewNote: string | null;
    createdAt: string;
    directors: { firstName: string; lastName: string; otherNames?: string; role?: string; bvnMasked: string }[];
    documentCount: number;
  } | null;
  limits: { label: string; perTransactionLabel: string; dailyLabel: string; balanceCapLabel: string };
}

/**
 * Business verification — the hub.
 *
 * Deliberately its own section, not a step inside `app/kyc/`. Individual KYC
 * verifies a person and raises their own limits; this verifies a company, needs
 * documents and directors, and is what unlocks QR acceptance. Mixing them would
 * mean one flow with two unrelated halves and a customer being asked for a CAC
 * certificate to raise their personal transfer limit.
 *
 * Progress is read from the server, like the KYC hub — there is no local notion
 * of "where am I", so the screen is correct after a reinstall.
 */
export default function BusinessHomeScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();

  const { data, isLoading, error, refetch } = useQuery<BusinessVerificationResponse>({
    queryKey: ['business-verification'],
    queryFn: () => api.get<BusinessVerificationResponse>('/api/business/verification'),
    // The row changes when compliance decides, which happens while nobody is
    // looking at this screen.
    staleTime: 0,
  });

  const application = data?.application ?? null;
  const status = application ? statusCopy(application.status, application.reviewNote) : null;
  const missingDocs = application ? missingRequiredDocuments(
    // Only the count comes back, not the kinds — so a non-zero count is treated
    // as "something is attached" and the documents screen shows the detail.
    application.documentCount > 0 ? [{ kind: 'CAC_CERTIFICATE' }, { kind: 'TIN_CERTIFICATE' }] : [],
  ) : [];

  const toneColor = (tone: string) =>
    tone === 'success' ? colors.success : tone === 'error' ? colors.destructive : colors.warning;

  return (
    <View style={[styles.screen, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Business verification" subtitle="Register your company for business limits" />

      <ScrollView
        contentContainerStyle={[styles.body, { paddingBottom: insets.bottom + 32 }]}
        showsVerticalScrollIndicator={false}
      >
        {isLoading ? (
          <View style={styles.centre}>
            <ActivityIndicator color={colors.primary} />
          </View>
        ) : error ? (
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Text style={[styles.cardTitle, { color: colors.foreground }]}>Could not load this</Text>
            <Text style={[styles.cardBody, { color: colors.mutedForeground }]}>
              Check your connection and try again.
            </Text>
            <Button title="Try again" variant="outline" size="sm" onPress={() => refetch()} />
          </View>
        ) : application && status ? (
          <>
            <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <View style={[styles.tile, { backgroundColor: `${toneColor(status.tone)}1A` }]}>
                <Feather
                  name={status.tone === 'success' ? 'check-circle' : status.tone === 'error' ? 'alert-circle' : 'clock'}
                  size={19}
                  color={toneColor(status.tone)}
                />
              </View>
              <Text style={[styles.cardTitle, { color: colors.foreground }]}>{status.title}</Text>
              <Text style={[styles.cardBody, { color: colors.mutedForeground }]}>{status.body}</Text>

              <View style={[styles.divider, { backgroundColor: colors.border }]} />

              <Row label="Business" value={application.businessName} colors={colors} />
              <Row label="CAC number" value={application.registrationNumber} colors={colors} />
              {application.tin ? <Row label="TIN" value={application.tin} colors={colors} /> : null}
              <Row
                label="Directors"
                value={String(application.directors?.length ?? 0)}
                colors={colors}
              />
              <Row label="Documents" value={String(application.documentCount)} colors={colors} last />

              {status.canResubmit ? (
                <Button
                  title="Start a new application"
                  size="sm"
                  onPress={() => router.push('/business/details')}
                  style={styles.stretch}
                />
              ) : null}
            </View>

            {application.directors?.length ? (
              <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
                <Text style={[styles.sectionLabel, { color: colors.mutedForeground }]}>Directors</Text>
                {application.directors.map((d, i) => (
                  <View
                    key={`${d.bvnMasked}-${i}`}
                    style={[
                      styles.row,
                      i === application.directors.length - 1
                        ? null
                        : { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
                    ]}
                  >
                    <View style={styles.flex}>
                      <Text style={[styles.rowTitle, { color: colors.foreground }]}>{directorName(d)}</Text>
                      <Text style={[styles.rowSub, { color: colors.mutedForeground }]}>
                        {d.role ? `${d.role} · ` : ''}BVN {d.bvnMasked}
                      </Text>
                    </View>
                  </View>
                ))}
              </View>
            ) : null}

            {application.status !== 'APPROVED' ? (
              <TouchableOpacity
                onPress={() => router.push('/business/documents')}
                activeOpacity={0.7}
                accessibilityRole="button"
                accessibilityLabel="Manage your business documents"
                style={[styles.card, styles.linkCard, { backgroundColor: colors.card, borderColor: colors.border }]}
              >
                <View style={[styles.tile, { backgroundColor: colors.secondary }]}>
                  <Feather name="paperclip" size={18} color={colors.accentForeground} />
                </View>
                <View style={styles.flex}>
                  <Text style={[styles.cardTitle, { color: colors.foreground }]}>Documents</Text>
                  <Text style={[styles.cardBody, { color: colors.mutedForeground }]}>
                    {application.documentCount === 0
                      ? 'Attach your CAC and TIN certificates'
                      : missingDocs.length
                        ? `Still needed: ${missingDocs.join(', ')}`
                        : `${application.documentCount} attached`}
                  </Text>
                </View>
                <Feather name="chevron-right" size={18} color={colors.mutedForeground} />
              </TouchableOpacity>
            ) : null}
          </>
        ) : (
          <>
            <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <View style={[styles.tile, { backgroundColor: colors.secondary }]}>
                <Feather name="briefcase" size={19} color={colors.accentForeground} />
              </View>
              <Text style={[styles.cardTitle, { color: colors.foreground }]}>Verify your business</Text>
              <Text style={[styles.cardBody, { color: colors.mutedForeground }]}>
                A verified business gets higher limits and can take payments by QR code. You will need your CAC
                registration number, your TIN, and details for each director.
              </Text>
              <Button title="Get started" size="sm" onPress={() => router.push('/business/details')} />
            </View>

            <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <Text style={[styles.sectionLabel, { color: colors.mutedForeground }]}>What you will need</Text>
              {[
                { icon: 'file-text', label: 'CAC registration number', hint: 'From your certificate of incorporation' },
                { icon: 'hash', label: 'Tax Identification Number', hint: 'Your TIN, issued by FIRS' },
                { icon: 'users', label: 'Director details', hint: 'Name, address, date of birth and BVN for each' },
                { icon: 'paperclip', label: 'Your certificates', hint: 'CAC and TIN documents, as photos or PDFs' },
              ].map((item, i, arr) => (
                <View
                  key={item.label}
                  style={[
                    styles.row,
                    i === arr.length - 1
                      ? null
                      : { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
                  ]}
                >
                  <View style={[styles.smallTile, { backgroundColor: `${colors.primary}15` }]}>
                    <Feather name={item.icon as any} size={15} color={colors.primary} />
                  </View>
                  <View style={styles.flex}>
                    <Text style={[styles.rowTitle, { color: colors.foreground }]}>{item.label}</Text>
                    <Text style={[styles.rowSub, { color: colors.mutedForeground }]}>{item.hint}</Text>
                  </View>
                </View>
              ))}
            </View>
          </>
        )}

        {data?.limits ? (
          <Text style={[styles.footnote, { color: colors.mutedForeground }]}>
            You are on {data.limits.label}. Per transfer {data.limits.perTransactionLabel}, daily{' '}
            {data.limits.dailyLabel}, balance cap {data.limits.balanceCapLabel}.
          </Text>
        ) : null}
      </ScrollView>
    </View>
  );
}

function Row({
  label,
  value,
  colors,
  last,
}: {
  label: string;
  value: string;
  colors: any;
  last?: boolean;
}) {
  return (
    <View
      style={[
        styles.detailRow,
        last ? null : { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
      ]}
    >
      <Text style={[styles.detailLabel, { color: colors.mutedForeground }]}>{label}</Text>
      <Text style={[styles.detailValue, { color: colors.foreground }]} numberOfLines={1}>
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  body: { paddingHorizontal: 20, paddingTop: 4, gap: 16 },
  centre: { paddingVertical: 64, alignItems: 'center' },
  flex: { flex: 1 },
  stretch: { alignSelf: 'stretch' },
  card: {
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 18,
    gap: 12,
    overflow: 'hidden',
  },
  linkCard: { flexDirection: 'row', alignItems: 'center' },
  tile: { width: 44, height: 44, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  smallTile: { width: 30, height: 30, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  cardTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 16 },
  cardBody: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13.5, lineHeight: 20 },
  sectionLabel: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 11.5,
    letterSpacing: 0.6,
    textTransform: 'uppercase',
  },
  divider: { height: StyleSheet.hairlineWidth, marginVertical: 2 },
  detailRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 16, paddingVertical: 11 },
  detailLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  detailValue: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13.5, flexShrink: 1, textAlign: 'right' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 13 },
  rowTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  rowSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, marginTop: 2 },
  footnote: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 18, paddingHorizontal: 4 },
});
