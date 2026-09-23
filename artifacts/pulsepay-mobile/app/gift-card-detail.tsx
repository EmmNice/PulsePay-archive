/**
 * One gift card, and the code inside it.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## This screen holds a bearer instrument
 *
 * A voucher code plus its PIN is spendable by whoever has them — the same property a card number plus
 * CVV has. So this screen is modelled on `card-detail.tsx`'s reveal rather than on a normal detail
 * page, and it copies the three decisions that matter:
 *
 *   1. The code is behind a PIN step-up every time. Not once per session — every time.
 *   2. Hiding DISCARDS it from state, so showing it again re-authorises. `freshScreenState.test.ts`
 *      records that holding a decrypted PAN in component state was a bug class in this app; the same
 *      applies here.
 *   3. The code is displayed grouped for reading and copied ungrouped, because a code pasted into a
 *      merchant's checkout with spaces in it fails and the customer cannot tell why.
 *
 * The warning text comes from the server's own `warning` field rather than being written here, so the
 * sentence a customer reads is the one the server decided to say.
 */
import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { useColors } from '@/hooks/useColors';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useScreenInstance } from '@/hooks/useScreenInstance';
import { api, formatNaira } from '@/lib/api';
import { toUserMessage } from '@/lib/errors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { PinStepUp } from '@/components/PinStepUp';
import {
  canRevealVoucher,
  groupVoucherCode,
  shouldShowBalance,
  voucherStatusLabel,
  type VoucherOrderSummary,
} from '@/lib/voucherLogic';

interface VoucherReveal {
  code: string;
  pin: string | null;
  serial: string | null;
  expiresAt: string | null;
  warning?: string | null;
}

export default function GiftCardDetailRoute() {
  const instance = useScreenInstance('/gift-card-detail');
  return <GiftCardDetailScreen key={instance} />;
}

function GiftCardDetailScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const queryClient = useQueryClient();
  const params = useLocalSearchParams<{ id?: string }>();
  const id = typeof params.id === 'string' ? params.id : '';

  const [mode, setMode] = useState<'detail' | 'reveal-pin'>('detail');
  const [reveal, setReveal] = useState<VoucherReveal | null>(null);
  const [busy, setBusy] = useState(false);
  const [pinError, setPinError] = useState<string | undefined>();

  const voucherQ = useQuery({
    queryKey: ['voucher', id],
    queryFn: async () => await api.get<VoucherOrderSummary>(`/api/vouchers/${id}`),
    enabled: !!id,
    retry: 1,
  });

  const voucher = voucherQ.data ?? null;
  const state = voucherStatusLabel(voucher?.status);
  const revealable = canRevealVoucher(voucher?.status);

  /*
   * Fetch the LIVE remaining balance when the card is opened.
   *
   * A gift card is spent at a merchant till we never see, so the stored balance goes stale the moment
   * the customer uses it elsewhere — "make sure it's fetching the current amount anytime users use
   * their gift card". This asks the server (which asks the provider) once per open, for an issued card
   * only, then refreshes the row so the "₦X left" line is current. Fire-and-forget: the endpoint
   * degrades to the last-known figure, so a provider hiccup never blocks the screen, and the guard ref
   * stops it re-firing on every re-render or query refetch.
   */
  const balanceRefreshedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!id || voucher?.status !== 'issued') return;
    if (balanceRefreshedFor.current === id) return;
    balanceRefreshedFor.current = id;
    void (async () => {
      try {
        await api.post(`/api/vouchers/${id}/refresh-balance`, {});
        void queryClient.invalidateQueries({ queryKey: ['voucher', id] });
      } catch {
        /* Last-known balance already shows; a refresh failure is not worth surfacing. */
      }
    })();
  }, [id, voucher?.status, queryClient]);

  async function submitReveal(pin?: string, biometricAuthorization?: string) {
    setBusy(true);
    setPinError(undefined);
    try {
      const res = await api.post<VoucherReveal>(`/api/vouchers/${id}/reveal`, {
        ...(pin ? { pin } : {}),
        ...(biometricAuthorization ? { biometricAuthorization } : {}),
      });
      setReveal(res);
      setMode('detail');
      /* The server stamps `revealedAt` / `revealCount`, so the row is now stale. */
      void queryClient.invalidateQueries({ queryKey: ['voucher', id] });
    } catch (err: any) {
      setPinError(toUserMessage(err, 'bill'));
    } finally {
      setBusy(false);
    }
  }

  if (mode === 'reveal-pin') {
    return (
      <PinStepUp
        summary={`Show the code for your ${voucher?.productName ?? 'gift'} card.`}
        note="Your code is shown once and is not stored on this device. Anyone who has it can spend it."
        onComplete={(pin) => void submitReveal(pin)}
        onBack={() => {
          setMode('detail');
          setPinError(undefined);
        }}
        biometricScope="voucher_reveal"
        onBiometricAuthorized={(nonce) => void submitReveal(undefined, nonce)}
        error={pinError}
        loading={busy}
      />
    );
  }

  return (
    <View style={[styles.screen, { backgroundColor: colors.background }]}>
      <ScreenHeader
        title={voucher?.productName ?? 'Gift card'}
        subtitle={voucher ? state.label : undefined}
        onBack={() => router.back()}
      />

      <ScrollView contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 24 }]}>
        {voucherQ.isLoading && (
          <View style={styles.centre}>
            <ActivityIndicator color={colors.primary} />
          </View>
        )}

        {voucherQ.isError && (
          <View style={[styles.notice, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Text style={[styles.noticeText, { color: colors.mutedForeground }]}>
              We could not load this gift card. Please try again.
            </Text>
          </View>
        )}

        {voucher && (
          <>
            <View style={[styles.hero, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <Text style={[styles.heroLabel, { color: colors.mutedForeground }]}>Card value</Text>
              <Text style={[styles.heroValue, { color: colors.foreground }]}>{formatNaira(voucher.faceValue)}</Text>

              {shouldShowBalance(voucher) && (
                /*
                 * A gift card is not spend-once — the provider supports partial redemption, so what is
                 * LEFT is a different number from what it was worth. Shown with when we last checked,
                 * because this is a stored snapshot of a figure the provider owns and implying it is
                 * live would be a wrong number presented as a right one.
                 */
                <View style={styles.balanceRow}>
                  <Text style={[styles.balanceValue, { color: colors.foreground }]}>
                    {formatNaira(voucher.balance)} left
                  </Text>
                  {voucher.balanceUpdatedAt && (
                    <Text style={[styles.balanceHint, { color: colors.mutedForeground }]}>
                      as of {new Date(voucher.balanceUpdatedAt).toLocaleDateString('en-NG')}
                    </Text>
                  )}
                </View>
              )}

              <Text style={[styles.heroState, { color: state.tone === 'negative' ? colors.destructive : colors.mutedForeground }]}>
                {state.detail}
              </Text>
            </View>

            {revealable && (
              <TouchableOpacity
                style={[styles.revealToggle, { backgroundColor: colors.card, borderColor: colors.border }]}
                onPress={() => {
                  /* Hiding discards. Re-showing therefore re-authorises — the card-detail rule. */
                  if (reveal) {
                    setReveal(null);
                    return;
                  }
                  setPinError(undefined);
                  setMode('reveal-pin');
                }}
              >
                <Feather name={reveal ? 'eye-off' : 'eye'} size={16} color={colors.primary} />
                <Text style={[styles.revealToggleText, { color: colors.primary }]}>
                  {reveal ? 'Hide code' : 'Show code'}
                </Text>
              </TouchableOpacity>
            )}

            {reveal && (
              <View style={[styles.revealCard, { backgroundColor: colors.card, borderColor: colors.border }]}>
                <RevealRow label="Code" value={groupVoucherCode(reveal.code)} copyValue={reveal.code} />
                {reveal.pin && <RevealRow label="PIN" value={reveal.pin} copyValue={reveal.pin} />}
                {reveal.serial && <RevealRow label="Serial" value={reveal.serial} copyValue={reveal.serial} />}
                {reveal.warning && (
                  <Text style={[styles.revealNote, { color: colors.mutedForeground }]}>{reveal.warning}</Text>
                )}
              </View>
            )}

            <View style={[styles.meta, { borderColor: colors.border }]}>
              {voucher.voucherSerial && !reveal && (
                /*
                 * The serial is shown unrevealed on purpose: it identifies the card to support without
                 * being spendable, which is the same trade a card's last four makes. It means a customer
                 * raising a ticket has something safe to quote.
                 */
                <MetaRow label="Serial" value={voucher.voucherSerial} />
              )}
              {voucher.createdAt && (
                <MetaRow label="Bought" value={new Date(voucher.createdAt).toLocaleDateString('en-NG')} />
              )}
              {voucher.amountPaid !== undefined && voucher.amountPaid !== null && (
                <MetaRow label="You paid" value={formatNaira(voucher.amountPaid)} />
              )}
            </View>
          </>
        )}
      </ScrollView>
    </View>
  );
}

/** A copyable revealed value. `copyValue` exists because a code is shown grouped and copied bare. */
function RevealRow({ label, value, copyValue }: { label: string; value: string; copyValue?: string }) {
  const colors = useColors();
  const [copied, setCopied] = useState(false);
  const toCopy = copyValue ?? value;

  const handleCopy = async () => {
    if (!toCopy) return;
    await Clipboard.setStringAsync(toCopy);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <View style={styles.revealRow}>
      <Text style={[styles.revealLabel, { color: colors.mutedForeground }]}>{label}</Text>
      <View style={styles.revealValueWrap}>
        <Text style={[styles.revealValue, { color: colors.foreground }]} selectable>
          {value?.trim() ? value : '—'}
        </Text>
        <TouchableOpacity onPress={handleCopy} hitSlop={12} accessibilityLabel={`Copy ${label}`} style={styles.copyBtn}>
          <Feather name={copied ? 'check' : 'copy'} size={16} color={copied ? colors.success : colors.primary} />
        </TouchableOpacity>
      </View>
    </View>
  );
}

function MetaRow({ label, value }: { label: string; value: string }) {
  const colors = useColors();
  return (
    <View style={styles.metaRow}>
      <Text style={[styles.metaLabel, { color: colors.mutedForeground }]}>{label}</Text>
      <Text style={[styles.metaValue, { color: colors.foreground }]}>{value}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { padding: 20, gap: 16, flexGrow: 1 },
  centre: { paddingVertical: 40, alignItems: 'center' },
  hero: { padding: 20, borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, gap: 6 },
  heroLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  heroValue: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 28, letterSpacing: -0.6 },
  balanceRow: { flexDirection: 'row', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' },
  balanceValue: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  balanceHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  heroState: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 19, marginTop: 4 },
  revealToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 14,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  revealToggleText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  revealCard: { padding: 18, borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, gap: 14 },
  revealRow: { gap: 4 },
  revealLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12 },
  revealValueWrap: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  revealValue: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 17, letterSpacing: 0.5, flexShrink: 1 },
  copyBtn: { flexShrink: 0 },
  revealNote: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 18 },
  meta: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 14, gap: 10 },
  metaRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  metaLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  metaValue: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13 },
  notice: { padding: 16, borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, gap: 6 },
  noticeText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 19 },
});
