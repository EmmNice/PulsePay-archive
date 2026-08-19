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
import { api, ApiError } from '@/lib/api';
import { CardItem } from '@/components/CardItem';
import { PinStepUp } from '@/components/PinStepUp';
import { FormInput } from '@/components/FormInput';
import { Button } from '@/components/Button';
import { computeFundPreview, formatCardAmount, type CardFx } from '@/lib/cardFx';
import { toUserMessage } from '@/lib/errors';
import type { Card, CardReveal } from '@/lib/types';

/**
 * Card detail — balance, fund, withdraw, reveal, and Card Settings.
 *
 * A port of web's detail screen and its settings sheet, which mobile did not have
 * at all: freezing, the card PIN, spending controls, connected subscriptions and
 * termination were all web-only, so the same account could do materially different
 * things depending on which app was open.
 *
 * ## The funding bug this rewrite fixes
 *
 * The amount field and the PIN pad were on screen together, and the handler
 * verified the PIN BEFORE it validated the amount. Two consequences, both reported:
 *
 *   • A customer who had not typed an amount could enter their PIN and be shown
 *     "Enter a valid amount" directly beneath the PIN dots — which reads as
 *     "your PIN is wrong".
 *   • It had already spent a real attempt against the counter that pauses money-out
 *     for 24 hours after five failures. An amount typo could cost a day of
 *     transfers.
 *
 * And it did not work even when everything was right: the PIN went to
 * `/api/pin/verify` and the funding request was then posted WITHOUT it, while the
 * route is wrapped in `requirePinForDebit`, which reads `req.body.pin`. Every
 * attempt was refused with `PIN_REQUIRED`.
 *
 * So: the amount and the FX quote are fully validated first, the PIN is asked for
 * on its own step that states what it authorises, and the PIN travels WITH the
 * debit so the server verifies it once.
 */
type Mode = 'detail' | 'fund' | 'fund-pin' | 'withdraw' | 'reveal-pin' | 'settings';

/** "4514 1712 3456 5647" — grouped for reading. The raw digits are what gets copied. */
function groupPan(pan?: string | null): string {
  const digits = (pan ?? '').replace(/\s+/g, '');
  return digits ? digits.replace(/(.{4})/g, '$1 ').trim() : '';
}

export default function CardDetailScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();
  const { cardId } = useLocalSearchParams<{ cardId: string }>();

  const [mode, setMode] = useState<Mode>('detail');
  const [fundAmount, setFundAmount] = useState('');
  const [withdrawAmount, setWithdrawAmount] = useState('');
  const [pinError, setPinError] = useState('');
  const [attemptsLeft, setAttemptsLeft] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [reveal, setReveal] = useState<CardReveal | null>(null);
  const [actionError, setActionError] = useState('');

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
   * Live rate — only for a USD card, only while funding. `staleTime: 0` matches
   * web: an operator can change the rate at any time, so a rate cached from an
   * earlier visit must not be presented as current.
   */
  const fxQ = useQuery({
    queryKey: ['cards-fx'],
    queryFn: () => api.get<CardFx>('/api/cards/fx'),
    enabled: (mode === 'fund' || mode === 'fund-pin') && isUsd,
    staleTime: 0,
  });

  const fundNgn = parseFloat(fundAmount);
  const fundPreview = useMemo(() => computeFundPreview(fxQ.data, fundNgn), [fxQ.data, fundNgn]);

  /** Everything that must be true before the PIN is worth asking for. */
  const fundAmountValid =
    Number.isFinite(fundNgn) && fundNgn > 0 && (!isUsd || (!!fxQ.data && !!fundPreview?.acceptable));

  const refreshCard = async () => {
    await queryClient.invalidateQueries({ queryKey: ['cards'] });
    await queryClient.invalidateQueries({ queryKey: ['wallet'] });
    await queryClient.invalidateQueries({ queryKey: ['transactions'] });
  };

  const resetPinState = () => {
    setPinError('');
    setAttemptsLeft(null);
  };

  /**
   * Interpret a PIN-gate rejection, keeping the customer on the PIN step.
   *
   * Returns true when it was a PIN problem and has been handled. The four codes
   * come from `pinGate.ts` and each needs different treatment — a wrong PIN is
   * retryable with a budget, no PIN configured needs a setup trip, and a lockout is
   * not retryable at all, so showing a keypad would be a dead end.
   */
  const handlePinFailure = (err: any): boolean => {
    const code = err instanceof ApiError ? err.code : err?.code;
    const data = err?.data ?? {};

    if (code === 'WRONG_PIN') {
      setAttemptsLeft(typeof data.attemptsLeft === 'number' ? data.attemptsLeft : null);
      setPinError(data.message ?? 'Incorrect transaction PIN.');
      return true;
    }
    if (code === 'PIN_REQUIRED') {
      setPinError('Your transaction PIN is required.');
      return true;
    }
    if (code === 'PIN_SETUP_REQUIRED') {
      setMode('detail');
      resetPinState();
      Alert.alert(
        'Set your transaction PIN',
        data.message ??
          'Set your 4-digit transaction PIN first. Your funds are safe — this is a one-time setup.',
        [
          { text: 'Not now', style: 'cancel' },
          { text: 'Set PIN', onPress: () => router.push('/security') },
        ],
      );
      return true;
    }
    if (code === 'ACCOUNT_LOCKED') {
      setMode('detail');
      resetPinState();
      Alert.alert(
        'Money-out is paused',
        data.message ??
          'Too many incorrect PIN attempts. Money-out is paused for 24 hours. You can still sign in and view your balance.',
      );
      return true;
    }
    return false;
  };

  /** Fund. The PIN travels WITH the debit so the server verifies it exactly once. */
  const submitFund = async (pin: string) => {
    setBusy(true);
    setPinError('');
    try {
      await api.post(`/api/cards/${cardId}/fund`, {
        amountNgn: fundNgn,
        pin,
        ...(isUsd && fundPreview ? { expectedUsd: fundPreview.amountUsd } : {}),
      });
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      await refreshCard();
      setFundAmount('');
      resetPinState();
      setMode('detail');
    } catch (err: any) {
      if (handlePinFailure(err)) return;
      /*
       * The rate moved between preview and confirmation. The fix is "look at the
       * new number", not "try again", so the customer goes back to the amount step
       * where the new rate is displayed.
       */
      if (err instanceof ApiError && err.code === 'FX_RATE_CHANGED') {
        await queryClient.invalidateQueries({ queryKey: ['cards-fx'] });
        resetPinState();
        setMode('fund');
        setActionError('The rate changed. Please check the new amount and confirm again.');
        return;
      }
      setPinError(toUserMessage(err, 'card'));
    } finally {
      setBusy(false);
    }
  };

  /**
   * Reveal the full PAN and CVV. PIN-gated, server-side.
   *
   * A full card number plus CVV is spendable anywhere online, which makes this
   * more dangerous than a wallet transfer — and until now it was reachable with a
   * session alone. POST rather than GET because it carries a PIN and must never be
   * cached.
   */
  const submitReveal = async (pin: string) => {
    setBusy(true);
    setPinError('');
    try {
      const r = await api.post<CardReveal>(`/api/cards/${cardId}/reveal`, { pin });
      setReveal(r);
      resetPinState();
      setMode('detail');
    } catch (err: any) {
      if (handlePinFailure(err)) return;
      setPinError(toUserMessage(err, 'card'));
    } finally {
      setBusy(false);
    }
  };

  /**
   * Withdraw back to the wallet. Deliberately NO PIN.
   *
   * The server does not gate `/withdraw` with `requirePinForDebit`, and it is right
   * not to: the money moves from the customer's own card to the customer's own
   * wallet, so nothing leaves their control. The previous mobile flow asked for a
   * PIN, verified it client-side, and then sent the request without it — a prompt
   * that inconvenienced the customer and proved nothing to the server. Asking for a
   * PIN that nothing checks is the security theatre this codebase rejects
   * elsewhere; money leaving the wallet is still gated.
   */
  const submitWithdraw = async () => {
    const amount = parseFloat(withdrawAmount);
    if (!Number.isFinite(amount) || amount <= 0) {
      setActionError('Enter a valid amount.');
      return;
    }
    setBusy(true);
    setActionError('');
    try {
      await api.post(`/api/cards/${cardId}/withdraw`, isUsd ? { amountUsd: amount } : { amountNgn: amount });
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      await refreshCard();
      setWithdrawAmount('');
      setMode('detail');
    } catch (err: any) {
      setActionError(toUserMessage(err, 'card'));
    } finally {
      setBusy(false);
    }
  };

  /** Freeze / unfreeze. Never PIN-gated: a protective action must be instant. */
  const toggleFreeze = async () => {
    if (!card) return;
    const freezing = card.status === 'active';
    setBusy(true);
    try {
      await api.post(`/api/cards/${cardId}/${freezing ? 'freeze' : 'unfreeze'}`, {});
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      await refreshCard();
      setMode('detail');
    } catch (err: any) {
      Alert.alert('Could not update card', toUserMessage(err, 'card'));
    } finally {
      setBusy(false);
    }
  };

  const toggleAlerts = async () => {
    setBusy(true);
    try {
      await api.patch(`/api/cards/${cardId}/alerts`, {});
      await refreshCard();
    } catch (err: any) {
      Alert.alert('Could not update alerts', toUserMessage(err, 'card'));
    } finally {
      setBusy(false);
    }
  };

  const balance = card ? (typeof card.balance === 'string' ? parseFloat(card.balance) : card.balance) : 0;
  const last4 = (card?.maskedNumber ?? '').replace(/\D/g, '').slice(-4) || '••••';

  const headerTitle =
    mode === 'settings'
      ? 'Card Settings'
      : mode === 'fund' || mode === 'fund-pin'
        ? 'Fund Card'
        : mode === 'withdraw'
          ? 'Withdraw to Wallet'
          : mode === 'reveal-pin'
            ? 'Card Details'
            : 'Cards';

  const goBack = () => {
    setActionError('');
    resetPinState();
    if (mode === 'fund-pin') { setMode('fund'); return; }
    if (mode === 'detail') { router.back(); return; }
    setMode('detail');
  };

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <View style={[styles.header, { paddingTop: insets.top + 12, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={goBack} style={styles.back} hitSlop={10}>
          <Feather name={mode === 'detail' ? 'x' : 'arrow-left'} size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>{headerTitle}</Text>
        <View style={{ width: 32 }} />
      </View>

      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 32 }]}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
      >
        {cardsQ.isLoading ? (
          <ActivityIndicator color={colors.primary} style={{ marginTop: 40 }} />
        ) : !card ? (
          <Text style={[styles.notFound, { color: colors.mutedForeground }]}>Card not found.</Text>
        ) : (
          <>
            {/* ── DETAIL ── */}
            {mode === 'detail' && (
              <>
                <CardItem card={card} reveal={reveal} />

                {/*
                  Reveal / hide. Hiding DISCARDS the credentials rather than parking
                  them in state, so re-showing goes back through the PIN-gated
                  endpoint. Otherwise one authorisation reveals the card for the
                  rest of the session.
                */}
                <TouchableOpacity
                  style={styles.revealToggle}
                  onPress={() => {
                    if (reveal) { setReveal(null); return; }
                    resetPinState();
                    setMode('reveal-pin');
                  }}
                  accessibilityRole="button"
                >
                  <Feather name={reveal ? 'eye-off' : 'eye'} size={16} color={colors.mutedForeground} />
                  <Text style={[styles.revealToggleText, { color: colors.mutedForeground }]}>
                    {reveal ? 'Hide Card Details' : 'View Card Details'}
                  </Text>
                </TouchableOpacity>

                {reveal && (
                  <View style={[styles.revealCard, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: 16 }]}>
                    <RevealRow
                      label="Card Number"
                      value={groupPan(reveal.fullCardNumber)}
                      copyValue={reveal.fullCardNumber}
                      copyable
                    />
                    <RevealRow label="CVV" value={reveal.cvv} copyable={!!reveal.cvv} />
                    <RevealRow
                      label="Expiry"
                      value={`${reveal.expiryMonth}/${String(reveal.expiryYear).slice(-2)}`}
                    />
                    {reveal.cvvAvailable === false && (
                      <Text style={[styles.revealNote, { color: colors.mutedForeground }]}>
                        Your card issuer did not return a CVV for this card. Contact support if you
                        need it for a payment.
                      </Text>
                    )}
                  </View>
                )}

                {/* Balance */}
                <View style={[styles.balanceCard, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: 16 }]}>
                  <View>
                    <Text style={[styles.balanceLabel, { color: colors.mutedForeground }]}>Card Balance</Text>
                    <Text style={[styles.balanceValue, { color: colors.foreground }]}>
                      {formatCardAmount(balance, card.currency)}
                    </Text>
                  </View>
                  <View
                    style={[
                      styles.statusPill,
                      {
                        backgroundColor:
                          card.status === 'active'
                            ? `${colors.success}1F`
                            : card.status === 'frozen'
                              ? `${colors.warning}1F`
                              : colors.muted,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.statusText,
                        {
                          color:
                            card.status === 'active'
                              ? colors.success
                              : card.status === 'frozen'
                                ? colors.warning
                                : colors.mutedForeground,
                        },
                      ]}
                    >
                      {card.status.toUpperCase()}
                    </Text>
                  </View>
                </View>

                {actionError ? (
                  <View style={[styles.notice, { backgroundColor: `${colors.destructive}14`, borderRadius: 14 }]}>
                    <Feather name="alert-circle" size={15} color={colors.destructive} />
                    <Text style={[styles.noticeText, { color: colors.destructive }]}>{actionError}</Text>
                  </View>
                ) : null}

                {card.status !== 'terminated' && (
                  <>
                    <View style={styles.actionRow}>
                      <Button
                        title="Fund"
                        style={styles.halfBtn}
                        icon={<Feather name="arrow-down-left" size={15} color="#FFFFFF" />}
                        onPress={() => { setActionError(''); setFundAmount(''); setMode('fund'); }}
                        disabled={card.status === 'frozen'}
                      />
                      <Button
                        title="Withdraw"
                        variant="outline"
                        style={styles.halfBtn}
                        icon={<Feather name="arrow-up-right" size={15} color={colors.primary} />}
                        onPress={() => { setActionError(''); setWithdrawAmount(''); setMode('withdraw'); }}
                      />
                    </View>

                    <Button
                      title={card.status === 'frozen' ? 'Unfreeze Card' : 'Freeze Card'}
                      variant="secondary"
                      loading={busy}
                      icon={<Feather name="pause-circle" size={15} color={colors.foreground} />}
                      onPress={toggleFreeze}
                    />

                    <TouchableOpacity
                      style={styles.settingsLink}
                      onPress={() => setMode('settings')}
                      accessibilityRole="button"
                    >
                      <Feather name="settings" size={15} color={colors.mutedForeground} />
                      <Text style={[styles.settingsLinkText, { color: colors.mutedForeground }]}>
                        Card Settings
                      </Text>
                    </TouchableOpacity>
                  </>
                )}
              </>
            )}

            {/* ── FUND: amount ── */}
            {mode === 'fund' && (
              <>
                <Text style={[styles.h2, { color: colors.foreground }]}>Fund Card</Text>
                <Text style={[styles.subtle, { color: colors.mutedForeground }]}>•••• {last4}</Text>

                <FormInput
                  label="Amount"
                  placeholder="e.g. 5,000"
                  value={fundAmount}
                  onChangeText={(t) => { setFundAmount(t.replace(/[^0-9.]/g, '')); setActionError(''); }}
                  keyboardType="decimal-pad"
                  leftIcon={
                    <Text style={{ color: colors.mutedForeground, fontFamily: 'Outfit_600SemiBold', fontSize: 16 }}>₦</Text>
                  }
                />

                {/* Quick amounts, as on web. */}
                <View style={styles.chips}>
                  {[2000, 5000, 10000, 20000].map((amt) => (
                    <TouchableOpacity
                      key={amt}
                      style={[styles.chip, { borderColor: colors.border, backgroundColor: colors.card, borderRadius: 12 }]}
                      onPress={() => { setFundAmount(String(amt)); setActionError(''); }}
                      accessibilityRole="button"
                    >
                      <Text style={[styles.chipText, { color: colors.foreground }]}>
                        ₦{(amt / 1000).toFixed(0)}k
                      </Text>
                    </TouchableOpacity>
                  ))}
                </View>

                {/* FX preview — USD only, because only USD has a rate to disagree about. */}
                {isUsd && (
                  <View style={[styles.fxCard, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: 14 }]}>
                    {fxQ.isLoading ? (
                      <View style={styles.fxRow}>
                        <ActivityIndicator size="small" color={colors.mutedForeground} />
                        <Text style={[styles.fxMuted, { color: colors.mutedForeground }]}>
                          Fetching today's rate…
                        </Text>
                      </View>
                    ) : fxQ.isError || !fxQ.data ? (
                      // Never guess a rate on the client.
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
                          <Text style={[styles.fxNote, { color: colors.mutedForeground }]}>
                            Rate includes FX spread
                          </Text>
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

                {actionError ? (
                  <View style={[styles.notice, { backgroundColor: `${colors.destructive}14`, borderRadius: 14 }]}>
                    <Feather name="alert-circle" size={15} color={colors.destructive} />
                    <Text style={[styles.noticeText, { color: colors.destructive }]}>{actionError}</Text>
                  </View>
                ) : null}

                {/*
                  Continue to the PIN step ONLY once the amount and the rate are
                  valid. The PIN used to be collectable before any of this, which is
                  how an amount mistake turned into what looked like a PIN error and
                  spent a real attempt against the 24-hour lockout.
                */}
                <Button
                  title={
                    isUsd && fundPreview?.acceptable
                      ? `Continue — $${fundPreview.amountUsd.toFixed(2)}`
                      : 'Continue'
                  }
                  size="lg"
                  disabled={!fundAmountValid}
                  onPress={() => { resetPinState(); setMode('fund-pin'); }}
                />
              </>
            )}

            {/* ── FUND: PIN ── */}
            {mode === 'fund-pin' && (
              <PinStepUp
                summary={
                  isUsd && fundPreview
                    ? `Fund your card with ₦${fundNgn.toLocaleString('en-NG')} — $${fundPreview.amountUsd.toFixed(2)} at ₦${fxQ.data?.effectiveRate.toFixed(2)}/$1.`
                    : `Fund your card with ₦${fundNgn.toLocaleString('en-NG')}.`
                }
                note="The money moves from your PulsePay wallet to this card."
                onComplete={submitFund}
                error={pinError}
                loading={busy}
                attemptsLeft={attemptsLeft}
              />
            )}

            {/* ── REVEAL: PIN ── */}
            {mode === 'reveal-pin' && (
              <PinStepUp
                summary={`Show the full number, expiry and CVV for your card ending ${last4}.`}
                note="Your card details are shown once and are not stored on this device."
                onComplete={submitReveal}
                error={pinError}
                loading={busy}
                attemptsLeft={attemptsLeft}
              />
            )}

            {/* ── WITHDRAW ── */}
            {mode === 'withdraw' && (
              <>
                <Text style={[styles.h2, { color: colors.foreground }]}>Withdraw to Wallet</Text>
                <Text style={[styles.subtle, { color: colors.mutedForeground }]}>
                  Available: {formatCardAmount(balance, card.currency)}
                </Text>

                <FormInput
                  label={isUsd ? 'Amount ($)' : 'Amount (₦)'}
                  placeholder="0.00"
                  value={withdrawAmount}
                  onChangeText={(t) => { setWithdrawAmount(t.replace(/[^0-9.]/g, '')); setActionError(''); }}
                  keyboardType="decimal-pad"
                />

                {isUsd && (
                  <Text style={[styles.fxNote, { color: colors.mutedForeground }]}>
                    Converted to ₦ at the current spot rate.
                  </Text>
                )}

                {/*
                  No PIN. The money returns to the customer's own wallet and the
                  server does not gate this route — a prompt here would be a check
                  nothing verifies.
                */}
                <Text style={[styles.fxNote, { color: colors.mutedForeground }]}>
                  This moves money from your card back to your PulsePay wallet.
                </Text>

                {actionError ? (
                  <View style={[styles.notice, { backgroundColor: `${colors.destructive}14`, borderRadius: 14 }]}>
                    <Feather name="alert-circle" size={15} color={colors.destructive} />
                    <Text style={[styles.noticeText, { color: colors.destructive }]}>{actionError}</Text>
                  </View>
                ) : null}

                <Button
                  title="Withdraw to Wallet"
                  variant="outline"
                  size="lg"
                  loading={busy}
                  onPress={submitWithdraw}
                />
              </>
            )}

            {/* ── CARD SETTINGS ── */}
            {mode === 'settings' && (
              <>
                <Text style={[styles.h2, { color: colors.foreground }]}>Card Settings</Text>
                <Text style={[styles.subtle, { color: colors.mutedForeground }]}>
                  •••• {last4} · {(card.currency ?? 'USD').toUpperCase()}
                </Text>

                <View style={[styles.rows, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: 16 }]}>
                  <SettingsRow
                    icon="pause-circle"
                    label={card.status === 'frozen' ? 'Unfreeze Card' : 'Freeze Card'}
                    hint={
                      card.status === 'frozen'
                        ? 'Re-enable your card for transactions'
                        : 'Temporarily block all transactions on this card'
                    }
                    onPress={toggleFreeze}
                    disabled={busy}
                  />
                  <SettingsRow
                    icon="bell"
                    label="Transaction Alerts"
                    hint={
                      card.alertsEnabled
                        ? "You'll see alerts for fund, withdrawal & status changes on this card"
                        : 'Alerts are off — activity is still logged in your card history'
                    }
                    badge={card.alertsEnabled ? 'ACTIVE' : 'OFF'}
                    badgeTone={card.alertsEnabled ? 'success' : 'muted'}
                    onPress={toggleAlerts}
                    disabled={busy}
                  />
                  <SettingsRow
                    icon="key"
                    label="Card PIN"
                    hint={
                      card.cardPinHash
                        ? 'Change your card PIN for POS & ATM'
                        : 'Set a PIN to authorise card payments'
                    }
                    /*
                     * Not yet built on mobile. Stated plainly and pointed at web
                     * rather than rendered as a row that does nothing when tapped —
                     * a dead control is worse than an honest absence.
                     */
                    onPress={() =>
                      Alert.alert(
                        'Card PIN',
                        'Setting a card PIN is available on the PulsePay web app for now. We are bringing it to mobile shortly.',
                      )
                    }
                  />
                  <SettingsRow
                    icon="sliders"
                    label="Card Controls"
                    hint="Online payments, contactless & spending limits"
                    onPress={() =>
                      Alert.alert(
                        'Card Controls',
                        'Online payment, contactless and spending-limit controls are available on the PulsePay web app for now.',
                      )
                    }
                  />
                  <SettingsRow
                    icon="link-2"
                    label="Connected Subscriptions"
                    hint="Manage & revoke merchant billing access"
                    onPress={() =>
                      Alert.alert(
                        'Connected Subscriptions',
                        'Reviewing and revoking merchant billing access is available on the PulsePay web app for now.',
                      )
                    }
                  />
                  <SettingsRow
                    icon="help-circle"
                    label="Card Support"
                    hint="Get help with disputes, limits, and more"
                    onPress={() => router.push('/support')}
                  />
                  <SettingsRow
                    icon="trash-2"
                    label="Delete Card"
                    hint="Permanently remove this card — cannot be undone"
                    destructive
                    onPress={() =>
                      Alert.alert(
                        'Terminate this card?',
                        'The card will be cancelled with our card issuer and will stop working immediately.\n\n' +
                          'This cannot be undone — a terminated card can never be reactivated.\n\n' +
                          'Withdraw any remaining balance first: terminating does not move funds for you.',
                        [
                          { text: 'Cancel', style: 'cancel' },
                          {
                            text: 'Terminate',
                            style: 'destructive',
                            onPress: () =>
                              Alert.alert(
                                'Terminate on web',
                                'Terminating a card needs your transaction PIN and is available on the PulsePay web app for now.',
                              ),
                          },
                        ],
                      )
                    }
                    last
                  />
                </View>
              </>
            )}
          </>
        )}
      </ScrollView>
    </View>
  );
}

function SettingsRow({
  icon,
  label,
  hint,
  onPress,
  badge,
  badgeTone,
  destructive,
  disabled,
  last,
}: {
  icon: keyof typeof Feather.glyphMap;
  label: string;
  hint: string;
  onPress: () => void;
  badge?: string;
  badgeTone?: 'success' | 'muted';
  destructive?: boolean;
  disabled?: boolean;
  last?: boolean;
}) {
  const colors = useColors();
  const tint = destructive ? colors.destructive : colors.primary;
  return (
    <TouchableOpacity
      style={[
        styles.row,
        !last && { borderBottomColor: colors.border, borderBottomWidth: StyleSheet.hairlineWidth },
        disabled && { opacity: 0.5 },
      ]}
      onPress={onPress}
      disabled={disabled}
      activeOpacity={0.7}
      accessibilityRole="button"
    >
      <View style={[styles.rowIcon, { backgroundColor: `${tint}18` }]}>
        <Feather name={icon} size={17} color={tint} />
      </View>
      <View style={{ flex: 1 }}>
        <View style={styles.rowLabelLine}>
          <Text style={[styles.rowLabel, { color: destructive ? colors.destructive : colors.foreground }]}>
            {label}
          </Text>
          {badge ? (
            <View
              style={[
                styles.rowBadge,
                { backgroundColor: badgeTone === 'success' ? `${colors.success}1F` : colors.muted },
              ]}
            >
              <Text
                style={[
                  styles.rowBadgeText,
                  { color: badgeTone === 'success' ? colors.success : colors.mutedForeground },
                ]}
              >
                {badge}
              </Text>
            </View>
          ) : null}
        </View>
        <Text style={[styles.rowHint, { color: colors.mutedForeground }]}>{hint}</Text>
      </View>
      <Feather name="chevron-right" size={16} color={colors.mutedForeground} />
    </TouchableOpacity>
  );
}

/**
 * One revealed field, with a copy button where the value is worth copying.
 *
 * These three values exist to be typed into somebody else's checkout form, and a
 * 16-digit PAN read off a screen and retyped is where card payments fail —
 * a mistyped digit is indistinguishable from a declined card. `copyValue` is
 * separate because the PAN is DISPLAYED grouped in fours (how it is checked by
 * eye) but COPIED bare, since some checkout fields reject the spaced form.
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
    <View style={[styles.revealRow, { borderBottomColor: colors.border }]}>
      <Text style={[styles.revealLabel, { color: colors.mutedForeground }]}>{label}</Text>
      <View style={styles.revealValueWrap}>
        <Text style={[styles.revealValue, { color: colors.foreground }]} selectable>
          {shown}
        </Text>
        {copyable && toCopy ? (
          <TouchableOpacity onPress={handleCopy} hitSlop={12} accessibilityRole="button" accessibilityLabel={`Copy ${label}`}>
            <Feather name={copied ? 'check' : 'copy'} size={15} color={copied ? colors.success : colors.primary} />
          </TouchableOpacity>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingBottom: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  content: { padding: 20, gap: 14 },
  h2: { fontFamily: 'Outfit_700Bold', fontSize: 21, letterSpacing: -0.3 },
  subtle: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, marginTop: -8 },
  notFound: { textAlign: 'center', marginTop: 40, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15 },

  revealToggle: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  revealToggleText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13.5 },
  revealCard: { padding: 14, borderWidth: StyleSheet.hairlineWidth },
  revealRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  revealLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  revealValueWrap: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  revealValue: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
  revealNote: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, lineHeight: 17, marginTop: 10 },

  balanceCard: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 16,
    borderWidth: StyleSheet.hairlineWidth,
  },
  balanceLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  balanceValue: { fontFamily: 'Outfit_700Bold', fontSize: 26, marginTop: 2 },
  statusPill: { paddingHorizontal: 9, paddingVertical: 4, borderRadius: 8 },
  statusText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 10, letterSpacing: 0.6 },

  actionRow: { flexDirection: 'row', gap: 12 },
  halfBtn: { flex: 1 },
  settingsLink: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingVertical: 6 },
  settingsLinkText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13.5 },

  chips: { flexDirection: 'row', gap: 8 },
  chip: { flex: 1, paddingVertical: 9, borderWidth: StyleSheet.hairlineWidth, alignItems: 'center' },
  chipText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },

  fxCard: { padding: 14, borderWidth: StyleSheet.hairlineWidth, gap: 8 },
  fxRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  fxLine: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline' },
  fxDivider: { height: StyleSheet.hairlineWidth },
  fxMuted: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  fxValue: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  fxReceive: { fontFamily: 'Outfit_700Bold', fontSize: 18 },
  fxNote: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, lineHeight: 17 },
  fxError: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12 },

  notice: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 13 },
  noticeText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, flex: 1, lineHeight: 18 },

  rows: { borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14 },
  rowIcon: { width: 36, height: 36, borderRadius: 11, alignItems: 'center', justifyContent: 'center' },
  rowLabelLine: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  rowLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14.5 },
  rowBadge: { paddingHorizontal: 6, paddingVertical: 2, borderRadius: 5 },
  rowBadgeText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 9, letterSpacing: 0.5 },
  rowHint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, lineHeight: 16, marginTop: 2 },
});
