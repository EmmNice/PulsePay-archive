import React, { useState } from 'react';
import {
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useAccountNumber } from '@/hooks/useAccountNumber';
import { api } from '@/lib/api';
import { Button } from '@/components/Button';
import {
  canonicalAmountLabel,
  groupAmountInput,
  parseAmountInput,
  sanitiseAmountInput,
} from '@/lib/amountInput';

/**
 * Tap-to-fill deposit amounts.
 *
 * Larger than the transfer presets on purpose: somebody is topping a wallet up to spend
 * from later, not paying a specific bill, so the useful figures are round and bigger.
 */
const DEPOSIT_PRESETS = [5000, 10000, 20000, 50000] as const;

/** The floor the funding route enforces. Kept here so the message and the check agree. */
const MIN_DEPOSIT = 100;

export default function AddMoneyScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const [tab, setTab] = useState<'bank' | 'card'>('bank');
  const [copied, setCopied] = useState(false);
  /** A clipboard write that threw. Previously swallowed, so the button looked dead. */
  const [copyFailed, setCopyFailed] = useState(false);
  const [cardAmount, setCardAmount] = useState('');
  const [cardLoading, setCardLoading] = useState(false);
  const [cardError, setCardError] = useState('');

  /*
   * The one shared account hook, not a second query on the same key.
   *
   * This screen used to declare its own `useQuery({ queryKey: ['virtual-account'] })`
   * with a DIFFERENT `queryFn` from `useAccountNumber`'s. Two fetchers sharing one cache
   * entry meant whichever mounted first won and the other silently read its payload —
   * so opening Add Money rewrote the entry the dashboard's balance card renders from,
   * and vice versa, with different `staleTime`, `retry` and `enabled` settings applied
   * depending on the order the customer happened to navigate in.
   *
   * Worse, its `queryFn` was:
   *
   *     try { return await api.get('/api/virtual-account'); }
   *     catch { return await api.post('/api/virtual-account/create'); }
   *
   * A blanket catch, so ANY failure — a 401, a 500, a dropped connection, or the 404
   * that legitimately means "not provisioned yet" — silently issued a POST that opens a
   * real bank account at 9PSB. Reading a screen is not consent to provision. It also
   * defeated the provider isolation added elsewhere: the create endpoint's response was
   * written straight into the cache without going through the checks the hook applies.
   *
   * Provisioning is now only ever triggered by the explicit control on the home screen.
   */
  const account = useAccountNumber();

  /**
   * Copy the account number, and confirm it happened.
   *
   * The haptic is not decoration. This is the one action on the screen with no visible
   * result anywhere else — the clipboard is invisible — so without a definite
   * confirmation a customer taps it two or three times to be sure, then switches to
   * their bank app not knowing whether it took. A tick, a label change and a tap you can
   * feel are three channels saying the same thing.
   *
   * The failure branch is no longer silent: a swallowed clipboard error left the label
   * reading "Copy" with no explanation, which is indistinguishable from a dead button.
   */
  const handleCopy = async () => {
    const acct = account.accountNumber;
    if (!acct) return;
    try {
      const Clipboard = await import('expo-clipboard');
      await Clipboard.setStringAsync(acct);
      setCopied(true);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopyFailed(true);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      setTimeout(() => setCopyFailed(false), 2600);
    }
  };

  const handleCardFund = async () => {
    /*
     * `parseAmountInput` rather than `parseFloat`, for two reasons that were both live
     * bugs here. It strips the thousands separators the field now displays — `parseFloat`
     * would read "100,000" as 100 and fund the wallet with a hundred naira. And it
     * returns `null` instead of `NaN` for junk: the old `!amt || amt < 100` let `NaN`
     * through the second test (every comparison against NaN is false), so a malformed
     * amount reached the funding call.
     */
    const amt = parseAmountInput(cardAmount);
    if (amt === null || amt < MIN_DEPOSIT) {
      setCardError(`Minimum amount is ₦${MIN_DEPOSIT}`);
      return;
    }
    setCardError('');
    setCardLoading(true);
    try {
      const res = await api.post<{ authorizationUrl?: string; reference: string }>(
        '/api/wallet/fund-card/initialize',
        { amount: amt }
      );
      if (res.authorizationUrl) {
        const WebBrowser = await import('expo-web-browser');
        await WebBrowser.openBrowserAsync(res.authorizationUrl);
        // verify after browser closes
        try {
          await api.post('/api/wallet/fund-card/verify', { reference: res.reference });
        } catch {}
      }
    } catch (err: any) {
      setCardError(err?.message || 'Failed to initialize card payment');
    } finally {
      setCardLoading(false);
    }
  };

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <View style={[styles.header, { paddingTop: insets.top + 16, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.back}>
          <Feather name="x" size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Add Money</Text>
        <View style={{ width: 32 }} />
      </View>

      {/* Tabs */}
      <View style={[styles.tabRow, { backgroundColor: colors.muted }]}>
        {(['bank', 'card'] as const).map((t) => (
          <TouchableOpacity
            key={t}
            style={[styles.tabBtn, tab === t && { backgroundColor: colors.card, borderRadius: 10 }]}
            onPress={() => setTab(t)}
          >
            <Feather
              name={t === 'bank' ? 'arrow-down-circle' : 'credit-card'}
              size={16}
              color={tab === t ? colors.primary : colors.mutedForeground}
            />
            <Text style={[styles.tabText, { color: tab === t ? colors.primary : colors.mutedForeground }]}>
              {t === 'bank' ? 'Bank Transfer' : 'Debit Card'}
            </Text>
          </TouchableOpacity>
        ))}
      </View>

      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        {tab === 'bank' && (
          <View style={styles.section}>
            <Text style={[styles.hint, { color: colors.mutedForeground }]}>
              Transfer any amount to the account below. Your wallet is credited instantly.
            </Text>
            {account.isLoading ? (
              <ActivityIndicator color={colors.primary} style={{ marginTop: 20 }} />
            ) : account.accountNumber ? (
              <>
                {/* Bank name, account name and number all come from the SAME record via the
                    shared hook, so they cannot describe different accounts. */}
                {/*
                  ── The dedicated account, as one card ─────────────────────────
                  Bank name, account name and number belong to the same account, so they
                  go in the same container. They used to be two `DetailRow`s — label
                  left, value right, a hairline apart — and then the number in a separate
                  tinted box, which read as three unrelated facts rather than one set of
                  bank details to copy across.

                  Elevated with a border, a shadow and a raised surface rather than a
                  hardcoded dark hex: this screen has a light theme too, and the palette
                  is a warm coral, so a fixed `#1E1E2E` would drop a cool navy card onto a
                  cream canvas. `colors.card` is the token that plays this role in both.
                */}
                <View
                  style={[
                    styles.acctCard,
                    {
                      backgroundColor: colors.card,
                      borderColor: colors.border,
                      shadowColor: colors.foreground,
                    },
                  ]}
                >
                  <View style={styles.acctCardHead}>
                    <View style={[styles.acctBankMark, { backgroundColor: `${colors.primary}1F` }]}>
                      <Feather name="home" size={15} color={colors.primary} />
                    </View>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={[styles.acctBank, { color: colors.foreground }]} numberOfLines={1}>
                        {account.bankName ?? 'PulsePay'}
                      </Text>
                      <Text style={[styles.acctHolder, { color: colors.mutedForeground }]} numberOfLines={1}>
                        {account.accountName ?? ''}
                      </Text>
                    </View>
                  </View>

                  <View style={[styles.acctDivider, { backgroundColor: colors.border }]} />

                  <Text style={[styles.acctLabel, { color: colors.mutedForeground }]}>Account number</Text>
                  {/*
                    Tabular figures and wide tracking, and `selectable` so the number can
                    also be picked up by long-press — a customer reading it aloud or
                    typing it into another app needs the digits to be individually
                    legible, which a proportional font does not give.
                  */}
                  <Text style={[styles.acctNum, { color: colors.foreground }]} selectable>
                    {account.accountNumber}
                  </Text>

                  {/*
                    The copy action as a full-width pill, not a small button squeezed
                    beside the digits. It is the only thing anybody comes to this screen
                    to do, so it gets the width — and it states its own result, because
                    the clipboard is invisible and a tap with no visible effect gets
                    tapped three more times.
                  */}
                  <TouchableOpacity
                    style={[
                      styles.copyPill,
                      {
                        backgroundColor: copied
                          ? colors.success
                          : copyFailed
                            ? colors.destructive
                            : colors.primaryFill,
                      },
                    ]}
                    onPress={handleCopy}
                    activeOpacity={0.85}
                    accessibilityRole="button"
                    accessibilityLabel={
                      copied
                        ? 'Account number copied'
                        : `Copy account number ${(account.accountNumber ?? '').split('').join(' ')}`
                    }
                    testID="add-money-copy"
                  >
                    <Feather
                      name={copied ? 'check-circle' : copyFailed ? 'alert-circle' : 'copy'}
                      size={17}
                      color={copied ? colors.successForeground : '#FFFFFF'}
                    />
                    <Text
                      style={[
                        styles.copyPillText,
                        { color: copied ? colors.successForeground : '#FFFFFF' },
                      ]}
                    >
                      {copied ? 'Copied!' : copyFailed ? 'Could not copy — long-press the number' : 'Copy account number'}
                    </Text>
                  </TouchableOpacity>
                </View>
              </>

            ) : (
              /*
                No account yet. This used to be a dead end — the words "No virtual
                account yet" with nothing to press — because provisioning happened as a
                silent side effect of the removed `catch` above. Now it says which state
                the customer is in and sends them to the control that acts on it.
              */
              <View style={{ gap: 10, alignItems: 'center' }}>
                <Text style={{ color: colors.mutedForeground, textAlign: 'center' }}>
                  {account.nextAction === 'RETRY_PROVISIONING'
                    ? "We couldn't create your account number. You can try again from the home screen."
                    : account.nextAction === 'VERIFY_IDENTITY'
                      ? 'Verify your identity to get an account number for funding.'
                      : "You don't have an account number yet."}
                </Text>
                <Button title="Go to home screen" variant="outline" onPress={() => router.replace('/(tabs)')} />
              </View>
            )}
          </View>
        )}

        {tab === 'card' && (
          <View style={styles.section}>
            {/* No gateway named — the customer is paying PulsePay, not our processor. */}
            <Text style={[styles.hint, { color: colors.mutedForeground }]}>
              Fund your wallet instantly using a Nigerian debit card.
            </Text>
            {/*
              ── The amount ─────────────────────────────────────────────────────
              Grouped as it is typed, so six zeros cannot be mistaken for five.

              The field holds the CLEAN value and displays the grouped one — see
              lib/amountInput.ts for why those must not be the same string. This was a
              plain field whose only guard was a character-class strip, so ₦100,000 and
              ₦10,000 differed by one glyph in a 15pt font at the moment money is
              committed.
            */}
            <View style={{ gap: 12 }}>
              <Text style={[styles.fieldLabel, { color: colors.mutedForeground }]}>Amount</Text>
              <View style={styles.amountRow}>
                <Text
                  style={[
                    styles.amountPrefix,
                    { color: cardAmount ? colors.foreground : colors.mutedForeground },
                  ]}
                >
                  ₦
                </Text>
                <TextInput
                  value={groupAmountInput(cardAmount)}
                  onChangeText={(t) => { setCardAmount(sanitiseAmountInput(t)); setCardError(''); }}
                  placeholder="0"
                  placeholderTextColor={colors.mutedForeground}
                  keyboardType="decimal-pad"
                  style={[styles.amountInput, { color: colors.foreground }]}
                  accessibilityLabel="Amount to deposit"
                  testID="add-money-amount"
                />
              </View>
              <View style={[styles.amountRule, { backgroundColor: colors.border }]} />

              {/*
                The settled figure, spelled out in full. This is the `₦100,000.00` form —
                shown here rather than forced into the field, because auto-completing "1"
                to "1.00" as it is typed puts the caret after the decimals and makes "10"
                unreachable.
              */}
              {canonicalAmountLabel(cardAmount) ? (
                <Text style={[styles.amountCanonical, { color: colors.mutedForeground }]} testID="add-money-canonical">
                  Depositing {canonicalAmountLabel(cardAmount)}
                </Text>
              ) : null}

              <View style={styles.pillRow}>
                {DEPOSIT_PRESETS.map((preset) => {
                  const active = parseAmountInput(cardAmount) === preset;
                  return (
                    <TouchableOpacity
                      key={preset}
                      style={[
                        styles.pill,
                        {
                          backgroundColor: active ? colors.primary : colors.card,
                          borderColor: active ? colors.primary : colors.border,
                        },
                      ]}
                      onPress={() => { setCardAmount(String(preset)); setCardError(''); }}
                      activeOpacity={0.8}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      testID={`add-money-preset-${preset}`}
                    >
                      <Text
                        style={[
                          styles.pillText,
                          { color: active ? colors.primaryForeground : colors.foreground },
                        ]}
                      >
                        ₦{preset.toLocaleString()}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
            </View>

            {cardError ? <Text style={[styles.errorText, { color: colors.destructive }]}>{cardError}</Text> : null}
            <Button
              title={
                canonicalAmountLabel(cardAmount)
                  ? `Pay ${canonicalAmountLabel(cardAmount)}`
                  : 'Pay with Card'
              }
              onPress={handleCardFund}
              loading={cardLoading}
              size="lg"
            />
          </View>
        )}

        {/*
          ── Instant deposit reassurance ──────────────────────────────────────
          Shown on both tabs, because both are instant and the question ("has it
          arrived?") is the same either way.

          Deliberately a statement of mechanism, not a promise of a deadline: it says
          auto-credited, which is what the webhook does, and gives the usual timing
          rather than a guarantee we cannot keep when the provider is slow. A pill that
          promised "within 10 seconds" would be the screen's own words used against us on
          the day 9PSB takes a minute.
        */}
        <View style={[styles.instantPill, { backgroundColor: `${colors.success}14`, borderColor: `${colors.success}33` }]}>
          <Feather name="zap" size={13} color={colors.success} />
          <Text style={[styles.instantText, { color: colors.success }]}>
            Instant deposit · auto-credited, usually in under 10 seconds
          </Text>
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingBottom: 16, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { padding: 4 },
  headerTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17 },
  tabRow: { flexDirection: 'row', margin: 16, borderRadius: 12, padding: 4 },
  tabBtn: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingVertical: 10 },
  tabText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  content: { paddingHorizontal: 20, gap: 12 },
  section: { gap: 14 },
  hint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, lineHeight: 20 },
  fieldLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, letterSpacing: 0.2 },

  /* ── The dedicated account card ──────────────────────────────────────────
     Elevation from a border plus a low-opacity shadow, so it reads as raised on both
     themes. `elevation` is the Android half; the shadow* keys are iOS. */
  acctCard: {
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 18,
    gap: 12,
    shadowOpacity: 0.1,
    shadowRadius: 14,
    shadowOffset: { width: 0, height: 6 },
    elevation: 3,
  },
  acctCardHead: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  acctBankMark: { width: 34, height: 34, borderRadius: 11, alignItems: 'center', justifyContent: 'center' },
  acctBank: { fontFamily: 'Outfit_600SemiBold', fontSize: 15.5 },
  acctHolder: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, marginTop: 1 },
  acctDivider: { height: StyleSheet.hairlineWidth, marginVertical: 2 },
  acctLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 11.5, letterSpacing: 0.4, textTransform: 'uppercase' },
  /* Tabular figures: a NUBAN is read digit by digit, and proportional glyphs make a
     run of 1s and 7s ambiguous at exactly the moment it must not be. */
  acctNum: {
    fontFamily: 'Outfit_700Bold',
    fontSize: 27,
    letterSpacing: 2.5,
    fontVariant: ['tabular-nums'],
  },
  copyPill: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 9,
    height: 52,
    borderRadius: 26,
    paddingHorizontal: 16,
    marginTop: 4,
  },
  copyPillText: { fontFamily: 'Outfit_600SemiBold', fontSize: 15, flexShrink: 1 },

  /* ── Amount ──────────────────────────────────────────────────────────────── */
  amountRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  amountPrefix: { fontFamily: 'Outfit_700Bold', fontSize: 32 },
  amountInput: { flex: 1, fontFamily: 'Outfit_700Bold', fontSize: 32, letterSpacing: -0.5, padding: 0 },
  amountRule: { height: StyleSheet.hairlineWidth, marginTop: -2 },
  amountCanonical: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5 },
  pillRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 13,
    height: 36,
    borderRadius: 18,
    borderWidth: 1.5,
  },
  pillText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },

  /* ── Instant deposit pill ────────────────────────────────────────────────── */
  instantPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    alignSelf: 'center',
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
    marginTop: 6,
  },
  instantText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 11.5, flexShrink: 1 },

  errorText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
});
