import React, { useRef, useState } from 'react';
import {
  ActivityIndicator,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { router, useLocalSearchParams } from 'expo-router';
import { useQuery } from '@tanstack/react-query';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { ScreenHeader } from '@/components/ScreenHeader';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { api, formatNaira } from '@/lib/api';
import {
  categoryLabel,
  classifyTransaction,
  parseAmount,
  statusPresentation,
  txTitle,
  transactionTimeline,
  type StatusTone,
} from '@/lib/transactionsLogic';
import { ShareReceipt } from '@/components/ShareReceipt';
import { useReceiptDocumentCapture, ViewFullReceipt } from '@/components/FullReceipt';
import type { ReceiptData } from '@/lib/receipt';
import { buildTransactionReceipt } from '@/lib/receiptFromTransaction';
import {
  customerGatewayReference,
  sanitizeCustomerNote,
  maskTail,
} from '@/lib/customerFacing';
import { parsedBillFields } from '@/lib/receiptFields';
import { fullName } from '@/lib/profileLogic';
import { useAuth } from '@/context/AuthContext';
import { useAccountNumber } from '@/hooks/useAccountNumber';
import type { Transaction } from '@/lib/types';
import { useScreenInstance } from '@/hooks/useScreenInstance';

function toneColor(tone: StatusTone, colors: ReturnType<typeof useColors>): string {
  switch (tone) {
    case 'success':
      return colors.credit;
    case 'pending':
      return colors.warning;
    case 'destructive':
      return colors.destructive;
    default:
      return colors.mutedForeground;
  }
}

function formatDateLong(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('en-NG', { day: 'numeric', month: 'long', year: 'numeric' });
}

function formatTime(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString('en-NG', { hour: 'numeric', minute: '2-digit' });
}

function TransactionDetailScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { user } = useAuth();
  const { accountNumber } = useAccountNumber();

  const { data: tx, isLoading, isError } = useQuery({
    queryKey: ['transaction', id],
    queryFn: () => api.get<Transaction>(`/api/transactions/${id}`),
    enabled: !!id,
    retry: 1,
  });

  const copy = async (value: string) => {
    await Clipboard.setStringAsync(value);
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
  };

  const receiptData = (): ReceiptData | null =>
    tx ? buildTransactionReceipt(tx, { accountName: fullName(user ?? {}) || null, accountNumber }) : null;

  const { documentRef, documentNode } = useReceiptDocumentCapture(receiptData());

  if (isLoading) {
    return (
      <View style={[styles.flex, { backgroundColor: colors.background }]}>
        <ScreenHeader title="Transaction" />
        <ActivityIndicator style={styles.loader} color={colors.primary} />
      </View>
    );
  }

  if (isError || !tx) {
    return (
      <View style={[styles.flex, { backgroundColor: colors.background }]}>
        <ScreenHeader title="Transaction" />
        <View style={styles.empty}>
          <View style={[styles.emptyIcon, { backgroundColor: `${colors.destructive}18` }]}>
            <Feather name="alert-circle" size={28} color={colors.destructive} />
          </View>
          <Text style={[styles.emptyTitle, { color: colors.foreground }]}>Transaction not found</Text>
          <Text style={[styles.emptyText, { color: colors.mutedForeground }]}>
            This transaction could not be found or does not belong to your account.
          </Text>
          <TouchableOpacity onPress={() => router.replace('/transactions')}>
            <Text style={[styles.retry, { color: colors.primary }]}>Back to transactions</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  const meta = classifyTransaction(tx);
  const incoming = meta.direction === 'in';
  const status = statusPresentation(tx.status);
  const statusTint = toneColor(status.tone, colors);
  const amount = parseAmount(tx.amount);

  const billFields = parsedBillFields(sanitizeCustomerNote(tx.note), {
    meterToken: tx.meterToken,
  });
  const publicGatewayRef = customerGatewayReference(tx.gatewayTransactionReference);
  const displayReference = tx.customerReference ?? publicGatewayRef;

  const failed = status.tone === 'destructive';
  const timeline = transactionTimeline(tx.status);

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Transaction details" />
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 32 }]}
        showsVerticalScrollIndicator={false}
      >
        {}
        <View style={styles.summaryGroup}>
        <View
          style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}
        >
          <View style={[styles.cardTop, { borderBottomColor: colors.border }]}>
            <View style={styles.cardTopLeft}>
              <View
                style={[
                  styles.typeIcon,
                  { backgroundColor: incoming ? `${colors.credit}18` : `${colors.destructive}18` },
                ]}
              >
                <Feather
                  name={(meta.icon as keyof typeof Feather.glyphMap) ?? 'activity'}
                  size={20}
                  color={incoming ? colors.credit : colors.destructive}
                />
              </View>
              <View style={styles.typeText}>
                {}
                <Text style={[styles.typeLabel, { color: colors.foreground }]} numberOfLines={1}>
                  {txTitle(tx)}
                </Text>
                <Text style={[styles.typeSub, { color: colors.mutedForeground }]} numberOfLines={1}>
                  {}
                  {categoryLabel(meta.category)} · {meta.label}
                </Text>
              </View>
            </View>
            <View style={[styles.statusBadge, { backgroundColor: `${statusTint}18` }]}>
              <Text style={[styles.statusText, { color: statusTint }]}>{status.label}</Text>
            </View>
          </View>

          {}
          <View style={[styles.amountBlock, { borderBottomColor: colors.border }]}>
            {}
            <Text style={[styles.amountCaption, { color: colors.mutedForeground }]}>
              {incoming ? 'Amount received' : 'Total debited'}
            </Text>
            <Text style={[styles.amount, { color: incoming ? colors.credit : colors.foreground }]}>
              {incoming ? '+' : '-'}
              {formatNaira(amount)}
            </Text>
          </View>

          {}
          <View style={styles.timeline}>
            {timeline.map((step, i) => {
              const stepColor = step.done
                ? i === 2 && failed
                  ? colors.destructive
                  : colors.primary
                : colors.border;
              return (
                <View key={step.label} style={styles.timelineStep}>
                  {i > 0 && (
                    <View
                      style={[
                        styles.timelineLine,
                        { backgroundColor: step.done ? colors.primary : colors.border },
                      ]}
                    />
                  )}
                  {}
                  <View
                    style={[
                      styles.timelineDot,
                      { backgroundColor: step.active ? colors.warning : stepColor },
                    ]}
                  >
                    {step.done && (
                      <Feather
                        name={step.active ? 'clock' : i === 2 && failed ? 'x' : 'check'}
                        size={11}
                        color={colors.primaryForeground}
                      />
                    )}
                  </View>
                  <Text style={[styles.timelineLabel, { color: colors.mutedForeground }]}>
                    {step.label}
                  </Text>
                </View>
              );
            })}
          </View>
        </View>

        {}
        <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <DetailRow label="Type" value={meta.label} colors={colors} />
          {}
          {!!tx.counterpartyName && (
            <DetailRow
              label={incoming ? 'Received from' : 'Sent to'}
              value={tx.counterpartyName}
              colors={colors}
            />
          )}
          {!!tx.counterpartyBank && (
            <DetailRow label="Bank" value={tx.counterpartyBank} colors={colors} />
          )}
          {!!tx.counterpartyAccountNumber && (
            <DetailRow
              label="Account number"
              value={maskTail(tx.counterpartyAccountNumber) ?? tx.counterpartyAccountNumber}
              colors={colors}
              onCopy={() => copy(tx.counterpartyAccountNumber!)}
            />
          )}
          {}
          {billFields?.map((f) => (
            <DetailRow key={f.label} label={f.label} value={f.value} colors={colors} />
          ))}
          {!!tx.transferNote && <DetailRow label="Transfer note" value={tx.transferNote} colors={colors} />}
          {}
          {!!displayReference && (
            <DetailRow
              label="Reference"
              value={displayReference}
              colors={colors}
              onCopy={() => copy(displayReference)}
            />
          )}
          {!!tx.walletTransactionReference && (
            <DetailRow
              label={displayReference ? 'Transaction ID' : 'Reference'}
              value={tx.walletTransactionReference}
              colors={colors}
              onCopy={() => copy(tx.walletTransactionReference)}
            />
          )}
          <DetailRow label="Date" value={formatDateLong(tx.createdAt)} colors={colors} />
          <DetailRow label="Time" value={formatTime(tx.createdAt)} colors={colors} />
          <DetailRow label="Status" value={status.label} colors={colors} />
          <DetailRow label="Amount" value={formatNaira(amount)} colors={colors} last />
        </View>
        </View>

        {}
        {}
        <ViewFullReceipt receipt={receiptData()} />

        <View style={styles.actions}>
          {}
          {}
          <ShareReceipt
            receipt={receiptData()}
            captureRef={documentRef}
            label="Download receipt"
            containerStyle={styles.shareAction}
          />
          {!!tx.walletTransactionReference && (
            <TouchableOpacity
              style={[styles.actionBtn, { backgroundColor: colors.card, borderColor: colors.border }]}
              onPress={() => copy(tx.walletTransactionReference)}
              accessibilityRole="button"
            >
              <Feather name="copy" size={16} color={colors.foreground} />
              <Text style={[styles.actionText, { color: colors.foreground }]}>Copy reference</Text>
            </TouchableOpacity>
          )}
        </View>

        {}
        <TouchableOpacity
          style={[
            styles.reportBtn,
            failed
              ? { backgroundColor: colors.primaryFill }
              : { backgroundColor: colors.card, borderColor: colors.border, borderWidth: StyleSheet.hairlineWidth },
          ]}
          onPress={() =>
            router.push({ pathname: '/support/create', params: { transactionId: String(tx.id) } })
          }
          accessibilityRole="button"
        >
          <Feather name="alert-triangle" size={16} color={failed ? colors.primaryForeground : colors.foreground} />
          <Text
            style={[styles.actionText, { color: failed ? colors.primaryForeground : colors.foreground }]}
          >
            Report a problem
          </Text>
        </TouchableOpacity>
      </ScrollView>

      {}
      {documentNode}
    </View>
  );
}

function DetailRow({
  label,
  value,
  colors,
  onCopy,
  last,
}: {
  label: string;
  value: string;
  colors: ReturnType<typeof useColors>;
  onCopy?: () => void;
  last?: boolean;
}) {
  return (
    <View
      style={[
        styles.detailRow,
        !last && { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: colors.border },
      ]}
    >
      <Text style={[styles.detailLabel, { color: colors.mutedForeground }]}>{label}</Text>
      <View style={styles.detailValueWrap}>
        <Text style={[styles.detailValue, { color: colors.foreground }]} numberOfLines={1}>
          {value}
        </Text>
        {onCopy && (
          <TouchableOpacity onPress={onCopy} hitSlop={8} accessibilityLabel={`Copy ${label}`}>
            <Feather name="copy" size={14} color={colors.mutedForeground} />
          </TouchableOpacity>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  summaryGroup: { gap: 12 },

  flex: { flex: 1 },
  loader: { marginTop: 60 },
  content: { paddingHorizontal: 20, paddingTop: 4, gap: 16 },
  empty: { alignItems: 'center', gap: 10, paddingTop: 60, paddingHorizontal: 40 },
  emptyIcon: { width: 60, height: 60, borderRadius: 30, alignItems: 'center', justifyContent: 'center' },
  emptyTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 18 },
  emptyText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', lineHeight: 20 },
  retry: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15, marginTop: 4 },
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 18, overflow: 'hidden' },
  cardTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 10,
  },
  cardTopLeft: { flexDirection: 'row', alignItems: 'center', gap: 12, flex: 1 },
  typeIcon: { width: 44, height: 44, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  typeText: { flex: 1, gap: 2 },
  typeLabel: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  typeSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5 },
  statusBadge: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 20 },
  statusText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12 },
  amountBlock: { alignItems: 'center', paddingVertical: 20, borderBottomWidth: StyleSheet.hairlineWidth, gap: 4 },
  amountCaption: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  amount:{ fontFamily: 'PlusJakartaSans_700Bold', fontSize: 28, letterSpacing: 0 },
  timeline: { flexDirection: 'row', justifyContent: 'space-between', paddingHorizontal: 24, paddingVertical: 18 },
  timelineStep: { flex: 1, alignItems: 'center', gap: 6 },
  timelineLine: { position: 'absolute', top: 11, right: '50%', left: '-50%', height: 2 },
  timelineDot: {
    width: 24,
    height: 24,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 1,
  },
  timelineLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5 },
  detailRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingVertical: 13, gap: 12 },
  detailLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  detailValueWrap: { flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 1, maxWidth: '65%' },
  detailValue: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13.5, textAlign: 'right', flexShrink: 1 },
  actions: { flexDirection: 'row', gap: 12 },
  shareAction: { flex: 1 },
  actionBtn: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 14,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
  },
  actionText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  reportBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 14,
    borderRadius: 14,
  },
});

export default function TransactionDetailScreenRoute() {
  return <TransactionDetailScreen key={useScreenInstance('/transaction-detail')} />;
}
