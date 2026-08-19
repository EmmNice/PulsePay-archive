import React, { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Feather } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import * as Clipboard from 'expo-clipboard';
import { useColors } from '@/hooks/useColors';
import { useAuth } from '@/context/AuthContext';
import { api, ApiError, formatNaira } from '@/lib/api';
import { CardItem } from '@/components/CardItem';
import { PinPad } from '@/components/PinPad';
import { FormInput } from '@/components/FormInput';
import { Button } from '@/components/Button';
import { computeFundPreview, type CardFx } from '@/lib/cardFx';
import type { Card, CardReveal } from '@/lib/types';

type Mode = 'detail' | 'fund' | 'withdraw' | 'reveal';

export default function CardDetailScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const { verifyPin } = useAuth();
  const queryClient = useQueryClient();
  // Receives cardId (external UUID) from cards tab
  const { cardId } = useLocalSearchParams<{ cardId: string }>();

  const [mode, setMode] = useState<Mode>('detail');
  const [fundAmount, setFundAmount] = useState('');
  const [withdrawAmount, setWithdrawAmount] = useState('');
  const [pinError, setPinError] = useState('');
  const [loading, setLoading] = useState(false);
  const [reveal, setReveal] = useState<CardReveal | null>(null);

  // GET /api/cards returns the full list; find the selected card by cardId
  const cardsQ = useQuery({
    queryKey: ['cards'],
    queryFn: () => api.get<Card[]>('/api/cards'),
  });

  const card = useMemo(
    () => cardsQ.data?.find((c) => c.cardId === cardId),
    [cardsQ.data, cardId],
  );

  const isUsd = card?.currency === 'USD';

  /*
   * Live rate — only fetched for a USD card, only while the fund screen is
   * open. `staleTime: 0` matches web: an operator can change the rate at any
   * time, so a rate cached from an earlier visit to this screen must not be
   * shown as current.
   */
  const fxQ = useQuery({
    queryKey: ['cards-fx'],
    queryFn: () => api.get<CardFx>('/api/cards/fx'),
    enabled: mode === 'fund' && isUsd,
    staleTime: 0,
  });

  const fundNgn = parseFloat(fundAmount);
  const fundPreview = useMemo(() => computeFundPreview(fxQ.data, fundNgn), [fxQ.data, fundNgn]);

  const handleReveal = async () => {
    setLoading(true);
    try {
      // GET /api/cards/:cardId/reveal
      const r = await api.get<CardReveal>(`/api/cards/${cardId}/reveal`);
      setReveal(r);
      setMode('reveal');
    } catch (err: any) {
      Alert.alert('Error', err?.message || 'Could not reveal card');
    } finally {
      setLoading(false);
    }
  };

  const handleFundPin = async (pin: string) => {
    const pinCheck = await verifyPin(pin);
    if (!pinCheck.valid) {
      setPinError(pinCheck.message ?? 'Incorrect PIN');
      return;
    }
    const amtNgn = parseFloat(fundAmount);
    if (!amtNgn || amtNgn <= 0) { setPinError('Enter a valid amount'); return; }
    // A USD card cannot be funded without a rate to fund it at — mirrors the
    // disabled-button guard on web's confirm button.
    if (isUsd && (!fxQ.data || !fundPreview?.acceptable)) {
      setPinError('Could not confirm today\'s exchange rate. Please try again.');
      return;
    }
    setLoading(true);
    try {
      // POST /api/cards/:cardId/fund  { amountNgn, expectedUsd? }  — no pin in body
      await api.post(`/api/cards/${cardId}/fund`, {
        amountNgn: amtNgn,
        ...(isUsd && fundPreview ? { expectedUsd: fundPreview.amountUsd } : {}),
      });
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      await cardsQ.refetch();
      setMode('detail');
      setFundAmount('');
    } catch (err: any) {
      // The rate moved between preview and confirmation — the fix is "look at
      // the new number", not "try again", so this is handled distinctly (same
      // as web's FX_RATE_CHANGED branch).
      if (err instanceof ApiError && err.code === 'FX_RATE_CHANGED') {
        queryClient.invalidateQueries({ queryKey: ['cards-fx'] });
        setPinError("The rate changed. Please check the new amount and confirm again.");
        return;
      }
      setPinError(err?.message || 'Failed to fund card');
    } finally {
      setLoading(false);
    }
  };

  const handleWithdrawPin = async (pin: string) => {
    const pinCheck = await verifyPin(pin);
    if (!pinCheck.valid) {
      setPinError(pinCheck.message ?? 'Incorrect PIN');
      return;
    }
    const amt = parseFloat(withdrawAmount);
    if (!amt || amt <= 0) { setPinError('Enter a valid amount'); return; }
    setLoading(true);
    try {
      // POST /api/cards/:cardId/withdraw  { amount }
      await api.post(`/api/cards/${cardId}/withdraw`, { amount: amt });
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      await cardsQ.refetch();
      setMode('detail');
      setWithdrawAmount('');
    } catch (err: any) {
      setPinError(err?.message || 'Failed to withdraw');
    } finally {
      setLoading(false);
    }
  };

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <View style={[styles.header, { paddingTop: insets.top + 16, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => (mode === 'detail' ? router.back() : setMode('detail'))} style={styles.back}>
          <Feather name={mode === 'detail' ? 'x' : 'arrow-left'} size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Card Details</Text>
        <View style={{ width: 32 }} />
      </View>

      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        {cardsQ.isLoading ? (
          <ActivityIndicator color={colors.primary} style={{ marginTop: 40 }} />
        ) : card ? (
          <>
            {mode === 'detail' && (
              <>
                <CardItem card={card} />

                {/* Reveal section */}
                {reveal ? (
                  <View style={[styles.revealCard, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
                    <Text style={[styles.revealTitle, { color: colors.foreground }]}>Card Details</Text>
                    {/* Backend returns fullCardNumber, not pan */}
                    <RevealRow
                      label="Card Number"
                      value={groupPan(reveal.fullCardNumber)}
                      copyValue={reveal.fullCardNumber}
                      copyable
                    />
                    <RevealRow label="CVV" value={reveal.cvv} copyable />
                    <RevealRow label="Expiry" value={`${reveal.expiryMonth}/${reveal.expiryYear?.slice(-2)}`} />
                  </View>
                ) : (
                  <Button
                    title="Reveal Card Details"
                    variant="outline"
                    icon={<Feather name="eye" size={16} color={colors.primary} />}
                    onPress={handleReveal}
                    loading={loading}
                  />
                )}

                <View style={styles.actionRow}>
                  <Button title="Fund Card" style={styles.halfBtn} onPress={() => { setPinError(''); setFundAmount(''); setMode('fund'); }} />
                  <Button title="Withdraw" variant="outline" style={styles.halfBtn} onPress={() => { setPinError(''); setWithdrawAmount(''); setMode('withdraw'); }} />
                </View>
              </>
            )}

            {mode === 'fund' && (
              <>
                <FormInput
                  label="Amount to fund (₦)"
                  placeholder="0.00"
                  value={fundAmount}
                  onChangeText={(t) => setFundAmount(t.replace(/[^0-9.]/g, ''))}
                  keyboardType="decimal-pad"
                  leftIcon={<Text style={{ color: colors.mutedForeground, fontFamily: 'Outfit_600SemiBold', fontSize: 16 }}>₦</Text>}
                />

                {/*
                  CONVERSION PREVIEW — USD cards only. Mirrors web's
                  VirtualCards.tsx "fx-preview" block: the rate and the dollar
                  amount appear as soon as something is typed, so there is no
                  point in this flow where the customer commits to a naira
                  amount without knowing what it becomes in dollars.
                */}
                {isUsd && (
                  <View style={[styles.fxCard, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
                    {fxQ.isLoading ? (
                      <View style={styles.fxRow}>
                        <ActivityIndicator size="small" color={colors.mutedForeground} />
                        <Text style={[styles.fxMuted, { color: colors.mutedForeground }]}>Fetching today's rate…</Text>
                      </View>
                    ) : fxQ.isError || !fxQ.data ? (
                      // Never guess a rate on the client. If the server cannot
                      // quote one, say so and refuse rather than showing a
                      // plausible number.
                      <Text style={[styles.fxError, { color: colors.destructive }]}>
                        Could not load the exchange rate. Please try again in a moment.
                      </Text>
                    ) : !fxQ.data.isActive ? (
                      <Text style={[styles.fxError, { color: colors.destructive }]}>
                        USD funding is temporarily unavailable.
                      </Text>
                    ) : (
                      <>
                        <View style={styles.fxLine}>
                          <Text style={[styles.fxMuted, { color: colors.mutedForeground }]}>Rate</Text>
                          <Text style={[styles.fxValue, { color: colors.foreground }]}>
                            ₦{fxQ.data.effectiveRate.toLocaleString('en-NG', { maximumFractionDigits: 2 })} / $1
                          </Text>
                        </View>
                        <View style={[styles.fxDivider, { backgroundColor: colors.border }]} />
                        <View style={styles.fxLine}>
                          <Text style={[styles.fxMuted, { color: colors.mutedForeground }]}>You'll receive</Text>
                          <Text style={[styles.fxReceive, { color: colors.foreground }]}>
                            {fundPreview ? `$${fundPreview.amountUsd.toFixed(2)}` : '$0.00'}
                          </Text>
                        </View>
                        {fxQ.data.spreadIncluded && (
                          <Text style={[styles.fxNote, { color: colors.mutedForeground }]}>Rate includes FX spread</Text>
                        )}
                        {fundPreview?.belowMin && fxQ.data.minFundNgn !== null && (
                          <Text style={[styles.fxError, { color: colors.destructive }]}>
                            Minimum is ₦{fxQ.data.minFundNgn.toLocaleString('en-NG')}
                          </Text>
                        )}
                        {fundPreview?.aboveMax && fxQ.data.maxFundNgn !== null && (
                          <Text style={[styles.fxError, { color: colors.destructive }]}>
                            Maximum is ₦{fxQ.data.maxFundNgn.toLocaleString('en-NG')}
                          </Text>
                        )}
                        {fundPreview?.tooSmall && (
                          <Text style={[styles.fxError, { color: colors.destructive }]}>
                            That's less than $0.01 at today's rate.
                          </Text>
                        )}
                      </>
                    )}
                  </View>
                )}

                <PinPad
                  label={
                    isUsd && fundPreview
                      ? `Confirm — $${fundPreview.amountUsd.toFixed(2)}`
                      : 'Enter PIN to confirm'
                  }
                  onComplete={handleFundPin}
                  error={pinError}
                  loading={loading}
                />
              </>
            )}

            {mode === 'withdraw' && (
              <>
                <FormInput
                  label="Amount to withdraw"
                  placeholder="0.00"
                  value={withdrawAmount}
                  onChangeText={(t) => setWithdrawAmount(t.replace(/[^0-9.]/g, ''))}
                  keyboardType="decimal-pad"
                  leftIcon={<Text style={{ color: colors.mutedForeground, fontFamily: 'Outfit_600SemiBold', fontSize: 16 }}>₦</Text>}
                />
                <PinPad
                  label="Enter PIN to confirm"
                  onComplete={handleWithdrawPin}
                  error={pinError}
                  loading={loading}
                />
              </>
            )}

            {mode === 'reveal' && reveal && (
              <View style={[styles.revealCard, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}>
                <Text style={[styles.revealTitle, { color: colors.foreground }]}>Card Details</Text>
                <RevealRow
                  label="Card Number"
                  value={groupPan(reveal.fullCardNumber)}
                  copyValue={reveal.fullCardNumber}
                  copyable
                />
                <RevealRow label="CVV" value={reveal.cvv} copyable />
                <RevealRow label="Expiry" value={`${reveal.expiryMonth}/${reveal.expiryYear?.slice(-2)}`} />
                <Button title="Done" onPress={() => setMode('detail')} style={{ marginTop: 12 }} />
              </View>
            )}
          </>
        ) : (
          <Text style={[styles.notFound, { color: colors.mutedForeground }]}>Card not found.</Text>
        )}
      </ScrollView>
    </View>
  );
}

/**
 * One revealed field, with a copy button when the value is worth copying.
 *
 * ## Why copy matters here
 *
 * These three values exist to be typed into somebody else's checkout form. A
 * 16-digit PAN and a CVV read off the screen and retyped is where card payments
 * fail, and the customer cannot tell a mistyped digit from a declined card. There
 * was no way to copy either one.
 *
 * `copyValue` is separate from the displayed value: the PAN is shown grouped in
 * fours because that is how it is checked by eye, but a checkout field wants the
 * bare digits — pasting the spaced form is rejected by some of them.
 *
 * ## Colours
 *
 * These rows previously hardcoded `#64748B` and `#E2E8F0`, so on the dark theme
 * the label was near-invisible against the card and the divider glowed. Every
 * colour now comes from the theme.
 */
function RevealRow({
  label,
  value,
  copyValue,
  copyable = false,
}: {
  label: string;
  value?: string | null;
  copyValue?: string | null;
  copyable?: boolean;
}) {
  const colors = useColors();
  const [copied, setCopied] = useState(false);
  const shown = value?.trim() ? value : '—';
  const toCopy = (copyValue ?? value ?? '').trim();

  const handleCopy = async () => {
    if (!toCopy) return;
    await Clipboard.setStringAsync(toCopy);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <View style={[revealStyles.row, { borderBottomColor: colors.border }]}>
      <Text style={[revealStyles.label, { color: colors.mutedForeground }]}>{label}</Text>
      <View style={revealStyles.valueWrap}>
        <Text style={[revealStyles.value, { color: colors.foreground }]} selectable>
          {shown}
        </Text>
        {copyable && toCopy ? (
          <TouchableOpacity
            onPress={handleCopy}
            hitSlop={12}
            accessibilityRole="button"
            accessibilityLabel={`Copy ${label}`}
          >
            <Feather
              name={copied ? 'check' : 'copy'}
              size={15}
              color={copied ? colors.success : colors.primary}
            />
          </TouchableOpacity>
        ) : null}
      </View>
    </View>
  );
}

/** "4514 1712 3456 5647" — grouped for reading, never for pasting. */
function groupPan(pan?: string | null): string {
  const digits = (pan ?? '').replace(/\s+/g, '');
  if (!digits) return '';
  return digits.replace(/(.{4})/g, '$1 ').trim();
}

const revealStyles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  label: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  valueWrap: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  value: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
});

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingBottom: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  content: { padding: 20, gap: 16 },
  revealCard: { padding: 16, borderWidth: StyleSheet.hairlineWidth, gap: 2 },
  revealTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 15, marginBottom: 8 },
  actionRow: { flexDirection: 'row', gap: 12 },
  halfBtn: { flex: 1 },
  notFound: { textAlign: 'center', marginTop: 40, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15 },
  fxCard: { padding: 14, borderWidth: StyleSheet.hairlineWidth, gap: 8 },
  fxRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  fxLine: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline' },
  fxDivider: { height: StyleSheet.hairlineWidth },
  fxMuted: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  fxValue: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  fxReceive: { fontFamily: 'Outfit_700Bold', fontSize: 18 },
  fxNote: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11 },
  fxError: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12 },
});
