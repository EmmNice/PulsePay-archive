import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { useEffect, useRef } from 'react';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useColors } from '@/hooks/useColors';
import { api } from '@/lib/api';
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
        tone={shown.tone === 'success' ? 'success' : 'pending'}
        title={shown.title}
        subtitle={shown.body}
      />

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
});
