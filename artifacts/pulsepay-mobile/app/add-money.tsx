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
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { useAccountNumber } from '@/hooks/useAccountNumber';
import { api, formatNaira } from '@/lib/api';
import { toUserMessage } from '@/lib/errors';
import { Button } from '@/components/Button';
import { useScreenInstance } from '@/hooks/useScreenInstance';
import {
  canonicalAmountLabel,
  groupAmountInput,
  parseAmountInput,
  sanitiseAmountInput,
} from '@workspace/money-rules';

const DEPOSIT_PRESETS = [5000, 10000, 20000, 50000] as const;

const MIN_DEPOSIT = 100;

const FUNDING_CARDS_KEY = ['wallet', 'funding-cards'] as const;

interface FundingCard {
  id: number;
  last4: string | null;
  brand: string | null;
  issuer: string | null;
  expMonth: string | null;
  expYear: string | null;
  isActive: boolean;
  deactivatedReason: string | null;
  lastUsedAt: string | null;
  expired: boolean;
}

function AddMoneyScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const [tab, setTab] = useState<'bank' | 'card'>('bank');
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const queryClient = useQueryClient();
  const [cardAmount, setCardAmount] = useState('');
  const [selectedCardId, setSelectedCardId] = useState<number | null>(null);

  const cardsQ = useQuery({
    queryKey: FUNDING_CARDS_KEY,
    queryFn: () => api.get<{ cards: FundingCard[] }>('/api/wallet/funding-cards'),
    retry: false,
    staleTime: 60_000,
  });
  const allCards = cardsQ.data?.cards ?? [];
  const usableCards = allCards.filter((c) => c.isActive && !c.expired);
  const deadCards = allCards.filter((c) => !c.isActive || c.expired);
  const [cardLoading, setCardLoading] = useState(false);
  const [cardError, setCardError] = useState('');

  const account = useAccountNumber();

  // The card fee is quoted by the payment provider and paid by the customer on top, so the wallet
  // receives the amount typed. Shown before paying; the button says the total.
  const cardAmountValue = parseAmountInput(cardAmount);
  const feeQ = useQuery({
    queryKey: ['wallet', 'card-fee', cardAmountValue],
    queryFn: () => api.get<{ amount: number; fee: number; total: number }>(`/api/wallet/fund-card/fee?amount=${cardAmountValue}`),
    enabled: tab === 'card' && cardAmountValue !== null && cardAmountValue >= MIN_DEPOSIT,
    staleTime: 5 * 60_000,
    retry: false,
  });
  const cardFee = feeQ.data && feeQ.data.amount === cardAmountValue ? feeQ.data : null;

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
    const amt = parseAmountInput(cardAmount);
    if (amt === null || amt < MIN_DEPOSIT) {
      setCardError(`Minimum amount is ₦${MIN_DEPOSIT}`);
      return;
    }
    setCardError('');
    setCardLoading(true);
    try {
      if (selectedCardId !== null) {
        await api.post('/api/wallet/fund-card/charge-saved', {
          cardId: selectedCardId,
          amount: amt,
        });
        void queryClient.invalidateQueries({ queryKey: ['wallet'] });
        void queryClient.invalidateQueries({ queryKey: ['transactions'] });
        void queryClient.invalidateQueries({ queryKey: FUNDING_CARDS_KEY });
        setCardAmount('');
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        router.replace('/(tabs)');
        return;
      }

      const res = await api.post<{ authorizationUrl?: string; reference: string }>(
        '/api/wallet/fund-card/initialize',
        { amount: amt, channel: 'mobile_app' }
      );
      if (res.authorizationUrl) {
        const WebBrowser = await import('expo-web-browser');
        const RETURN_URL = 'pulsepay://add-money';
        await WebBrowser.openAuthSessionAsync(res.authorizationUrl, RETURN_URL);
        try {
          await api.post('/api/wallet/fund-card/verify', { reference: res.reference });
        } catch {}
        void queryClient.invalidateQueries({ queryKey: ['wallet'] });
        void queryClient.invalidateQueries({ queryKey: ['transactions'] });
        void queryClient.invalidateQueries({ queryKey: FUNDING_CARDS_KEY });
        setCardAmount('');
        router.replace('/(tabs)');
      }
    } catch (err: any) {
      if (selectedCardId !== null) {
        void queryClient.invalidateQueries({ queryKey: FUNDING_CARDS_KEY });
        setSelectedCardId(null);
      }
      setCardError(toUserMessage(err, 'bill'));
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
    } finally {
      setCardLoading(false);
    }
  };

  const forgetCard = useMutation({
    mutationFn: (cardId: number) => api.delete(`/api/wallet/funding-cards/${cardId}`),
    onSuccess: () => {
      setSelectedCardId(null);
      void queryClient.invalidateQueries({ queryKey: FUNDING_CARDS_KEY });
    },
  });

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <View style={[styles.header, { paddingTop: insets.top + 16, borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={() => router.back()} style={styles.back}>
          <Feather name="x" size={22} color={colors.foreground} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.foreground }]}>Add Money</Text>
        <View style={{ width: 32 }} />
      </View>

      {}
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

      {}
      <ScrollView
        style={styles.flex}
        contentContainerStyle={[
          styles.content,
          { paddingBottom: Math.max(insets.bottom, 12) + 16 },
        ]}
        showsVerticalScrollIndicator={false}
      >
        {tab === 'bank' && (
          <View style={styles.section}>
            <Text style={[styles.hint, { color: colors.mutedForeground }]}>
              Transfer any amount to the account below. Your wallet is credited instantly.
            </Text>
            {account.isLoading ? (
              <ActivityIndicator color={colors.primary} style={{ marginTop: 20 }} />
            ) : account.accountNumber ? (
              <>
                {}
                {}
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
                      {/*
                        The bank and the account name EXACTLY as 9PSB return them.
                        Nothing is substituted here, and nothing is reformatted. This is the account a
                        sender at another bank will look up, so the name shown must be the name their
                        bank returns on a name enquiry — if these two disagree, the sender is looking at
                        what reads as the wrong account and abandons the transfer.
                        `accountName` is the provider's own string, in the provider's own format.
                      */}
                      <Text style={[styles.acctBank, { color: colors.foreground }]} numberOfLines={1}>
                        {account.bankName ?? ''}
                      </Text>
                      <Text style={[styles.acctHolder, { color: colors.mutedForeground }]} numberOfLines={1}>
                        {account.accountName ?? ''}
                      </Text>
                    </View>
                  </View>

                  <View style={[styles.acctDivider, { backgroundColor: colors.border }]} />

                  <Text style={[styles.acctLabel, { color: colors.mutedForeground }]}>Account number</Text>
                  {}
                  <Text style={[styles.acctNum, { color: colors.foreground }]} selectable>
                    {account.accountNumber}
                  </Text>

                  {}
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
            {}
            <Text style={[styles.hint, { color: colors.mutedForeground }]}>
              Fund your wallet instantly using a Nigerian debit card.
            </Text>

            {}
            {usableCards.length > 0 && (
              <View style={{ gap: 10 }}>
                <Text style={[styles.fieldLabel, { color: colors.mutedForeground }]}>
                  Pay with a saved card
                </Text>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  keyboardShouldPersistTaps="handled"
                  contentContainerStyle={styles.cardStrip}
                >
                  {usableCards.map((c) => {
                    const active = selectedCardId === c.id;
                    return (
                      <TouchableOpacity
                        key={c.id}
                        style={[
                          styles.savedCard,
                          {
                            backgroundColor: active ? `${colors.primary}14` : colors.card,
                            borderColor: active ? colors.primary : colors.border,
                          },
                        ]}
                        onPress={() => setSelectedCardId(active ? null : c.id)}
                        activeOpacity={0.85}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        accessibilityLabel={`${c.brand ?? 'Card'} ending ${c.last4 ?? '••••'}`}
                        testID={`saved-card-${c.id}`}
                      >
                        <View style={styles.savedCardTop}>
                          <Feather
                            name="credit-card"
                            size={16}
                            color={active ? colors.primary : colors.mutedForeground}
                          />
                          {active ? (
                            <Feather name="check-circle" size={15} color={colors.primary} />
                          ) : null}
                        </View>
                        <Text
                          style={[styles.savedCardNum, { color: colors.foreground }]}
                          numberOfLines={1}
                        >
                          •••• {c.last4 ?? '••••'}
                        </Text>
                        <Text
                          style={[styles.savedCardMeta, { color: colors.mutedForeground }]}
                          numberOfLines={1}
                        >
                          {[c.brand, c.expMonth && c.expYear ? `${c.expMonth}/${c.expYear}` : null]
                            .filter(Boolean)
                            .join(' · ') || 'Saved card'}
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </ScrollView>

                {}
                {selectedCardId !== null && (
                  <TouchableOpacity
                    onPress={() => forgetCard.mutate(selectedCardId)}
                    disabled={forgetCard.isPending}
                    accessibilityRole="button"
                    testID="forget-saved-card"
                  >
                    <Text style={[styles.forgetLink, { color: colors.destructive }]}>
                      {forgetCard.isPending ? 'Removing…' : 'Remove this card'}
                    </Text>
                  </TouchableOpacity>
                )}
              </View>
            )}

            {}
            {deadCards.length > 0 && (
              <Text style={[styles.hint, { color: colors.mutedForeground }]}>
                {deadCards.length === 1
                  ? `Your card ending ${deadCards[0].last4 ?? '••••'} can no longer be used${deadCards[0].expired ? ' — it has expired' : ''}.`
                  : `${deadCards.length} saved cards can no longer be used.`}
              </Text>
            )}
            {}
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

              {}
              {canonicalAmountLabel(cardAmount) ? (
                <Text style={[styles.amountCanonical, { color: colors.mutedForeground }]} testID="add-money-canonical">
                  Depositing {canonicalAmountLabel(cardAmount)}
                </Text>
              ) : null}

              {cardFee ? (
                <View style={[styles.feeBox, { backgroundColor: colors.card, borderColor: colors.border }]} testID="add-money-card-fee">
                  <View style={styles.feeRow}>
                    <Text style={[styles.feeLabel, { color: colors.mutedForeground }]}>Card processing fee</Text>
                    <Text style={[styles.feeValue, { color: colors.foreground }]}>{formatNaira(cardFee.fee)}</Text>
                  </View>
                  <View style={styles.feeRow}>
                    <Text style={[styles.feeLabel, { color: colors.mutedForeground }]}>Your card is charged</Text>
                    <Text style={[styles.feeValue, { color: colors.foreground }]}>{formatNaira(cardFee.total)}</Text>
                  </View>
                  <View style={styles.feeRow}>
                    <Text style={[styles.feeLabel, { color: colors.mutedForeground }]}>Your wallet receives</Text>
                    <Text style={[styles.feeValueStrong, { color: colors.foreground }]}>{formatNaira(cardFee.amount)}</Text>
                  </View>
                </View>
              ) : feeQ.isError ? (
                <Text style={[styles.amountCanonical, { color: colors.mutedForeground }]}>
                  A card processing fee is added at payment. Bank transfer is free.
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
                cardFee
                  ? `Pay ${formatNaira(cardFee.total)}${selectedCardId !== null ? ' now' : ''}`
                  : canonicalAmountLabel(cardAmount)
                  ? `Pay ${canonicalAmountLabel(cardAmount)}${selectedCardId !== null ? ' now' : ''}`
                  : selectedCardId !== null
                    ? 'Pay with saved card'
                    : 'Pay with Card'
              }
              onPress={handleCardFund}
              loading={cardLoading}
              size="lg"
            />
          </View>
        )}

        {}
        <View style={[styles.instantPill, { backgroundColor: `${colors.credit}14`, borderColor: `${colors.credit}33` }]}>
          <Feather name="zap" size={13} color={colors.credit} />
          <Text style={[styles.instantText, { color: colors.credit }]}>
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
  headerTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 17 },
  tabRow: { flexDirection: 'row', margin: 16, borderRadius: 12, padding: 4 },
  tabBtn: { flex: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingVertical: 10 },
  tabText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  content: { paddingHorizontal: 20, gap: 12, flexGrow: 1 },
  section: { gap: 14 },
  hint: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, lineHeight: 20 },
  fieldLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, letterSpacing: 0.2 },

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
  acctBank: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15.5 },
  acctHolder: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, marginTop: 1 },
  acctDivider: { height: StyleSheet.hairlineWidth, marginVertical: 2 },
  acctLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 11.5, letterSpacing: 0.4, textTransform: 'uppercase' },
  acctNum: {
    fontFamily: 'PlusJakartaSans_700Bold',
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
  copyPillText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15, flexShrink: 1 },

  amountRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  amountPrefix: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 32 },
  amountInput: { flex: 1, fontFamily: 'PlusJakartaSans_700Bold', fontSize: 32, letterSpacing: 0, padding: 0 },
  amountRule: { height: StyleSheet.hairlineWidth, marginTop: -2 },
  amountCanonical: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12.5 },
  feeBox: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 10, gap: 6 },
  feeRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  feeLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  feeValue: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  feeValueStrong: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 13.5 },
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

  cardStrip: { gap: 10, paddingRight: 4, paddingVertical: 2 },
  savedCard: {
    width: 150,
    gap: 4,
    padding: 13,
    borderRadius: 16,
    borderWidth: 1.5,
  },
  savedCardTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  savedCardNum: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 16,
    letterSpacing: 1,
    fontVariant: ['tabular-nums'],
  },
  savedCardMeta: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5 },
  forgetLink: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12.5 },

  errorText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
});

export default function AddMoneyScreenRoute() {
  return <AddMoneyScreen key={useScreenInstance('/add-money')} />;
}
