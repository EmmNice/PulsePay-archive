import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { useEffect, useRef } from 'react';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useColors } from '@/hooks/useColors';
import { api, formatNaira } from '@/lib/api';
import { Button } from './Button';
import { ReceiptCard } from './ReceiptCard';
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
  }, [resolved?.title, queryClient]);
  const receiptRef = useRef<View>(null);

  const succeeded = shown.tone === 'success';
  const ground = succeeded ? colors.primaryFill : `${colors.warning}18`;
  const glyph = succeeded ? colors.primaryForeground : colors.warning;

  const receipt = transaction ? buildTransactionReceipt(transaction, owner) : null;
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

      {receipt ? (
        <View style={styles.receipt}>
          <ReceiptCard ref={receiptRef} data={receipt} />
          {}
          <ViewFullReceipt receipt={receipt} />
          <ShareReceipt receipt={receipt} variant="link" />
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
  receipt: { width: '100%', marginTop: 14, gap: 2 },
  cashback: { width: '100%', flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12, borderRadius: 12, borderWidth: 1, marginTop: 6 },
  cashbackTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  cashbackSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, marginTop: 2 },
});
