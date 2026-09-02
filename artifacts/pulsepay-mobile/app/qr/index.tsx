import { useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import QRCode from 'react-native-qrcode-svg';
import { useColors } from '@/hooks/useColors';
import { api, ApiError } from '@/lib/api';
import { ScreenHeader } from '@/components/ScreenHeader';
import { Button } from '@/components/Button';
import { FormInput } from '@/components/FormInput';
import {
  describeQrCode,
  formatQrAmount,
  qrBlocker,
  type QrCodeSummary,
  type QrEligibility,
} from '@/lib/qrCode';

interface QrMerchantResponse {
  provider: { enabled: boolean };
  merchant: {
    merchantNo: string;
    name: string;
    accountNo: string;
    accountName: string | null;
    merchantBearsFee: boolean;
    status: string;
  } | null;
  eligibility: QrEligibility;
  codes: QrCodeSummary[];
}

/**
 * "Get paid" — the merchant's own QR code.
 *
 * The code itself is rendered on the device from the EMVCo payload the server
 * stores. 9PSB return that payload as a string and never an image, and they have
 * no endpoint to fetch a code back once created, so the string we hold IS the
 * code — if it is not rendered here it cannot be shown at all.
 */
export default function QrHomeScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();
  const qrRef = useRef<any>(null);
  const [label, setLabel] = useState('');
  const [showCreate, setShowCreate] = useState(false);

  const { data, isLoading, error, refetch } = useQuery<QrMerchantResponse>({
    queryKey: ['qr-merchant'],
    queryFn: () => api.get<QrMerchantResponse>('/api/qr/merchant'),
  });

  const register = useMutation({
    mutationFn: () => api.post('/api/qr/merchant', {}),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['qr-merchant'] }),
    onError: (e: unknown) =>
      Alert.alert(
        'Could not set up QR payments',
        e instanceof ApiError ? e.message : 'Please try again.',
      ),
  });

  const createCode = useMutation({
    mutationFn: () => api.post('/api/qr/codes/fixed', { label: label.trim() }),
    onSuccess: () => {
      setLabel('');
      setShowCreate(false);
      queryClient.invalidateQueries({ queryKey: ['qr-merchant'] });
    },
    onError: (e: unknown) =>
      Alert.alert(
        'Could not create that code',
        e instanceof ApiError ? e.message : 'Please try again.',
      ),
  });

  const primary = data?.codes.find((c) => c.type === 'FIXED' && c.status === 'ACTIVE');
  const others = data?.codes.filter((c) => c.id !== primary?.id) ?? [];
  const blocker = data ? qrBlocker(data.eligibility) : null;

  const shareCode = async () => {
    if (!primary) return;
    try {
      /*
       * Shares the payload string, not a picture. A screenshot is what most
       * people actually want, but the string is the thing that always works: it
       * survives being pasted into a message, and any scanner can read it once
       * rendered. `react-native-view-shot` is already a dependency if an image
       * export is wanted later — the receipt uses it.
       */
      await Share.share({
        message: `Pay ${data?.merchant?.name ?? 'me'} on PulsePay:\n${primary.codeUrl}`,
      });
    } catch {
      /* the user dismissed the sheet */
    }
  };

  return (
    <View style={[styles.screen, { backgroundColor: colors.background }]}>
      <ScreenHeader
        title="Get paid"
        subtitle="Let customers pay you by scanning"
        right={
          <TouchableOpacity
            onPress={() => router.push('/qr/scan')}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Scan a QR code"
            style={[styles.iconBtn, { backgroundColor: colors.card, borderColor: colors.border }]}
          >
            <Feather name="maximize" size={17} color={colors.primary} />
          </TouchableOpacity>
        }
      />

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
            <Text style={[styles.cardTitle, { color: colors.foreground }]}>
              Could not load your codes
            </Text>
            <Text style={[styles.cardBody, { color: colors.mutedForeground }]}>
              Check your connection and try again.
            </Text>
            <Button title="Try again" variant="outline" size="sm" onPress={() => refetch()} />
          </View>
        ) : !data?.provider.enabled ? (
          <Notice
            icon="cloud-off"
            title="QR payments are unavailable"
            body="This is on our side, not yours. Please try again a little later."
          />
        ) : blocker && !data.merchant ? (
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <View style={[styles.tile, { backgroundColor: colors.secondary }]}>
              <Feather name="briefcase" size={19} color={colors.accentForeground} />
            </View>
            <Text style={[styles.cardTitle, { color: colors.foreground }]}>{blocker.title}</Text>
            <Text style={[styles.cardBody, { color: colors.mutedForeground }]}>
              {blocker.detail}
            </Text>
            {blocker.action === 'kyb' ? (
              <Button
                title="Verify my business"
                size="sm"
                // Straight to the business flow. This used to point at /account,
                // which was correct only once the Business row existed there —
                // sending the customer to a hub to find the thing they just asked
                // for is a step nobody needs.
                onPress={() => router.push('/business')}
              />
            ) : blocker.action === 'support' ? (
              <Button
                title="Contact support"
                variant="outline"
                size="sm"
                onPress={() => router.push('/support')}
              />
            ) : null}
          </View>
        ) : !data.merchant ? (
          <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <View style={[styles.tile, { backgroundColor: colors.secondary }]}>
              <Feather name="grid" size={19} color={colors.accentForeground} />
            </View>
            <Text style={[styles.cardTitle, { color: colors.foreground }]}>
              Set up QR payments
            </Text>
            <Text style={[styles.cardBody, { color: colors.mutedForeground }]}>
              We will register your business with your bank so customers can pay you by scanning a
              code. Money lands in your PulsePay account as usual.
            </Text>
            <Button
              title="Set up"
              size="sm"
              loading={register.isPending}
              onPress={() => register.mutate()}
            />
          </View>
        ) : (
          <>
            {primary ? (
              <View
                style={[styles.qrCard, { backgroundColor: colors.card, borderColor: colors.border }]}
              >
                <Text style={[styles.qrPayee, { color: colors.foreground }]}>
                  {data.merchant.name}
                </Text>
                <Text style={[styles.qrHint, { color: colors.mutedForeground }]}>
                  Scan to pay
                </Text>

                {/*
                  The quiet zone and the light plate are not decoration. A scanner
                  needs a light module colour and a margin to lock on, and the app's
                  surfaces are all warm-tinted — putting the code straight onto
                  `card` would lower contrast for the camera on the one element whose
                  entire job is to be machine-readable.
                */}
                <View style={styles.qrPlate}>
                  <QRCode
                    value={primary.codeUrl}
                    size={208}
                    backgroundColor="#FFFFFF"
                    color="#101418"
                    getRef={(c: any) => {
                      qrRef.current = c;
                    }}
                  />
                </View>

                <Text style={[styles.qrLabel, { color: colors.mutedForeground }]}>
                  {describeQrCode(primary).subtitle}
                </Text>

                <View style={styles.qrActions}>
                  <Button
                    title="Request an amount"
                    size="sm"
                    onPress={() => router.push('/qr/request')}
                    style={styles.flex}
                  />
                  <Button
                    title="Share"
                    variant="outline"
                    size="sm"
                    onPress={shareCode}
                    style={styles.flex}
                  />
                </View>
              </View>
            ) : (
              <View
                style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}
              >
                <Text style={[styles.cardTitle, { color: colors.foreground }]}>
                  Create your payment code
                </Text>
                <Text style={[styles.cardBody, { color: colors.mutedForeground }]}>
                  Give it a name so you can tell it apart later — your shop, a branch, or a till.
                </Text>
                {showCreate ? (
                  <>
                    <FormInput
                      label="Name"
                      value={label}
                      onChangeText={setLabel}
                      placeholder="e.g. Main counter"
                      autoCapitalize="words"
                    />
                    <Button
                      title="Create code"
                      size="sm"
                      loading={createCode.isPending}
                      disabled={!label.trim()}
                      onPress={() => createCode.mutate()}
                    />
                  </>
                ) : (
                  <Button title="Create code" size="sm" onPress={() => setShowCreate(true)} />
                )}
              </View>
            )}

            {others.length > 0 ? (
              <View
                style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}
              >
                <Text style={[styles.sectionLabel, { color: colors.mutedForeground }]}>
                  Your other codes
                </Text>
                {others.map((code, i) => {
                  const described = describeQrCode(code);
                  return (
                    <View
                      key={code.id}
                      style={[
                        styles.row,
                        i === others.length - 1
                          ? null
                          : { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
                      ]}
                    >
                      <View style={styles.flex}>
                        <Text style={[styles.rowTitle, { color: colors.foreground }]}>
                          {described.title}
                        </Text>
                        <Text style={[styles.rowSub, { color: colors.mutedForeground }]}>
                          {described.subtitle}
                        </Text>
                      </View>
                      {code.status === 'ACTIVE' ? null : (
                        <Text style={[styles.rowSub, { color: colors.warning }]}>Off</Text>
                      )}
                    </View>
                  );
                })}
              </View>
            ) : null}

            <Text style={[styles.footnote, { color: colors.mutedForeground }]}>
              {data.merchant.merchantBearsFee
                ? 'You cover the bank charge on QR payments, so customers pay exactly the amount shown.'
                : 'Customers cover the bank charge on QR payments, so they are asked for slightly more than the amount shown.'}
            </Text>
          </>
        )}
      </ScrollView>
    </View>
  );
}

function Notice({ icon, title, body }: { icon: any; title: string; body: string }) {
  const colors = useColors();
  return (
    <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
      <View style={[styles.tile, { backgroundColor: colors.secondary }]}>
        <Feather name={icon} size={19} color={colors.accentForeground} />
      </View>
      <Text style={[styles.cardTitle, { color: colors.foreground }]}>{title}</Text>
      <Text style={[styles.cardBody, { color: colors.mutedForeground }]}>{body}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  body: { paddingHorizontal: 20, paddingTop: 4, gap: 16 },
  centre: { paddingVertical: 64, alignItems: 'center' },
  flex: { flex: 1 },
  iconBtn: {
    width: 38,
    height: 38,
    borderRadius: 13,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: StyleSheet.hairlineWidth,
  },
  card: {
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 18,
    gap: 12,
    overflow: 'hidden',
  },
  tile: { width: 44, height: 44, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  cardTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 16 },
  cardBody: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13.5, lineHeight: 20 },
  sectionLabel: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 11.5,
    letterSpacing: 0.6,
    textTransform: 'uppercase',
  },
  qrCard: {
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 22,
    paddingHorizontal: 18,
    alignItems: 'center',
    gap: 6,
    overflow: 'hidden',
  },
  qrPayee: { fontFamily: 'Outfit_700Bold', fontSize: 19, letterSpacing: -0.3, textAlign: 'center' },
  qrHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5 },
  qrPlate: {
    backgroundColor: '#FFFFFF',
    padding: 16,
    borderRadius: 16,
    marginTop: 12,
    marginBottom: 10,
  },
  qrLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  qrActions: { flexDirection: 'row', gap: 10, alignSelf: 'stretch', marginTop: 14 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 13 },
  rowTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  rowSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, marginTop: 2 },
  footnote: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 12,
    lineHeight: 18,
    paddingHorizontal: 4,
  },
});
