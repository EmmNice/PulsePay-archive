import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { useEffect } from 'react';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useColors } from '@/hooks/useColors';
import { api, formatNaira } from '@/lib/api';
import { Button } from './Button';
import { CounterpartyLogo } from './CounterpartyLogo';
import { ShareReceipt } from './ShareReceipt';
import { SuccessHeader } from './SuccessHeader';
import { ViewFullReceipt } from './FullReceipt';
import { useReceiptOwner } from '@/hooks/useReceiptOwner';
import { buildTransactionReceipt, type ReceiptSource } from '@/lib/receiptFromTransaction';
import {
  describeResolvedOutcome,
  isTerminalLedgerStatus,
  type PurchaseOutcome,
} from '@/lib/purchaseOutcome';

const RESOLUTION_POLL_MS = 5_000;
const RESOLUTION_POLL_LIMIT = 36;

export function PurchaseResult({
  outcome,
  transaction,
  children,
}: {
  outcome: PurchaseOutcome;
  transaction?: (ReceiptSource & { id?: number | null }) | null;
  children?: React.ReactNode;
}) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const owner = useReceiptOwner();
  const queryClient = useQueryClient();

  const transactionId = transaction?.id ?? null;
  const unresolved =
    transactionId != null && !outcome.delivered && !isTerminalLedgerStatus(transaction?.status);

  const resolutionQ = useQuery<{ status?: string | null }>({
    queryKey: ['bill-resolution', transactionId],
    queryFn: () => api.get(`/api/transactions/${transactionId}`),
    enabled: unresolved,
    staleTime: 0,
    refetchInterval: (query) => {
      if (isTerminalLedgerStatus(query.state.data?.status)) return false;
      if (query.state.dataUpdateCount >= RESOLUTION_POLL_LIMIT) return false;
      return RESOLUTION_POLL_MS;
    },
    retry: 2,
  });

  const resolved = unresolved
    ? describeResolvedOutcome(outcome.what, resolutionQ.data?.status)
    : null;
  const shown = resolved ?? outcome;

  useEffect(() => {
    if (!resolved) return;
    void queryClient.invalidateQueries({ queryKey: ['wallet'] });
    void queryClient.invalidateQueries({ queryKey: ['transactions'] });
    void queryClient.invalidateQueries({ queryKey: ['cashback'] });
  }, [resolved?.title, queryClient]);

  const succeeded = shown.tone === 'success';
  const ground = succeeded ? colors.primaryFill : `${colors.warning}18`;
  const glyph = succeeded ? colors.primaryForeground : colors.warning;

  const receipt = transaction ? buildTransactionReceipt(transaction, owner) : null;
  // "08012345678" or the meter / smartcard number: who or what it was for.
  const recipient =
    receipt?.rows.find((r) => /phone|meter|smartcard|customer|account/i.test(r.label))?.value ?? null;
  const cashback = (transaction as { cashback?: { amount: number; percent: number | null; status: string; balance: number | null } } | null | undefined)?.cashback ?? null;

  return (
    <ScrollView
      style={[styles.flex, { backgroundColor: colors.background }]}
      contentContainerStyle={[
        styles.content,
        { paddingTop: insets.top + 60, paddingBottom: Math.max(insets.bottom, 12) + 16 },
      ]}
      showsVerticalScrollIndicator={false}
    >
      <SuccessHeader
        tone={shown.tone}
        title={shown.title}
        subtitle={shown.body}
      />

      {/* The reward, kept apart from the price: what was paid, what was earned, the balance now. */}
      {cashback && cashback.amount > 0 && shown.tone !== 'refunded' ? (
        <View style={[styles.cashback, { backgroundColor: `${colors.primaryFill}14`, borderColor: `${colors.primaryFill}33` }]} testID="purchase-cashback">
          <Feather name="gift" size={16} color={colors.primaryFill} />
          <View style={{ flex: 1 }}>
            <Text style={[styles.cashbackTitle, { color: colors.foreground }]}>
              {cashback.status === 'credited' || resolutionQ.data?.status === 'completed'
                ? `${formatNaira(cashback.amount)} cashback earned`
                : `${formatNaira(cashback.amount)} cashback once it's delivered`}
              {cashback.percent ? ` (${cashback.percent}%)` : ''}
            </Text>
            {typeof cashback.balance === 'number' ? (
              <Text style={[styles.cashbackSub, { color: colors.mutedForeground }]}>
                Cashback balance {formatNaira(cashback.balance)}. Use it on airtime or data.
              </Text>
            ) : null}
          </View>
        </View>
      ) : null}

      {/* A short summary; the full receipt is one tap away, so the screen stays short. */}
      {receipt ? (
        <View style={[styles.summary, { backgroundColor: colors.card, borderColor: colors.border }]} testID="purchase-summary">
          <View style={styles.summaryTop}>
            {receipt.mark ? <CounterpartyLogo spec={receipt.mark} size={36} /> : null}
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={[styles.summaryTitle, { color: colors.foreground }]} numberOfLines={1}>{receipt.title}</Text>
              {recipient ? (
                <Text style={[styles.summarySub, { color: colors.mutedForeground }]} numberOfLines={1}>{recipient}</Text>
              ) : null}
            </View>
            <Text style={[styles.summaryAmount, { color: colors.foreground }]}>{receipt.amount}</Text>
          </View>
          <View style={[styles.summaryActions, { borderTopColor: colors.border }]}>
            <ViewFullReceipt receipt={receipt} />
            <ShareReceipt receipt={receipt} variant="link" />
          </View>
        </View>
      ) : null}

      {children}

      {shown.showHistoryHint ? (
        <Button
          title="View in history"
          variant="outline"
          onPress={() => router.replace('/transactions')}
          style={styles.action}
        />
      ) : null}

      <Button
        title="Done"
        variant={shown.showHistoryHint ? 'ghost' : 'primary'}
        onPress={() => router.replace('/(tabs)')}
        style={styles.action}
      />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { flexGrow: 1, alignItems: 'center', paddingHorizontal: 28, gap: 10 },
  action: { marginTop: 12, width: '84%' },
  summary: { width: '100%', marginTop: 14, borderWidth: 1, borderRadius: 16, overflow: 'hidden' },
  summaryTop: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14 },
  summaryTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  summarySub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, marginTop: 2 },
  summaryAmount: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 15 },
  summaryActions: { borderTopWidth: StyleSheet.hairlineWidth, paddingHorizontal: 6, paddingBottom: 4 },
  cashback: { width: '100%', flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12, borderRadius: 12, borderWidth: 1, marginTop: 6 },
  cashbackTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  cashbackSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, marginTop: 2 },
});
