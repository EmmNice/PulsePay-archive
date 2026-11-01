import React, { useState } from 'react';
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
} from '@/lib/customerFacing';
import { parsedBillFields } from '@/lib/receiptFields';
import { fullName } from '@/lib/profileLogic';
import { useAuth } from '@/context/AuthContext';
import { useAccountNumber } from '@/hooks/useAccountNumber';
import type { Transaction } from '@/lib/types';
import { CounterpartyLogo } from '@/components/CounterpartyLogo';
import { markForTransaction } from '@/lib/counterpartyMark';
import { useScreenInstance } from '@/hooks/useScreenInstance';
import { useSecureScreen } from '@/lib/secureScreen';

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

/** "Oct 05, 2026 at 05:59 PM". */
function formatWhen(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const date = d.toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric', timeZone: 'Africa/Lagos' });
  const time = d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Lagos' });
  return `${date} at ${time}`;
}

/** "Oct 5, 2026 · 05:59 PM", for the status steps. */
function formatShort(iso?: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const date = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'Africa/Lagos' });
  const time = d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Lagos' });
  return `${date} · ${time}`;
}

function TransactionDetailScreen() {
  useSecureScreen('receipt');
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { user } = useAuth();
  const { accountNumber } = useAccountNumber();
  const [timelineOpen, setTimelineOpen] = useState(false);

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
  const pending = status.tone === 'pending';
  const isTransfer = meta.category === 'transfer';
  const isBill = ['airtime', 'data', 'electricity', 'cable'].includes(meta.category);
  const mark = markForTransaction(tx);
  const who = tx.counterpartyName || txTitle(tx);
  const destination = tx.counterpartyBank || who;
  const timeline = transactionTimeline(tx.status);
  const description = tx.transferNote || (isBill ? meta.label : null);

  const statusLine = failed
    ? status.label === 'Reversed'
      ? 'This payment was reversed and the money returned to your wallet.'
      : 'This payment did not go through. Any money taken has been returned.'
    : pending
      ? 'We are confirming this payment. You do not need to try again.'
      : status.label === 'Refunded'
        ? 'This payment was refunded to your wallet.'
        : isTransfer && !incoming && tx.counterpartyBank
          ? `${tx.counterpartyBank} received your transfer.`
          : incoming
            ? 'The money is in your wallet.'
            : 'The transaction has been completed.';

  const report = (issue?: string) =>
    router.push({
      pathname: '/support/create',
      params: {
        transactionId: String(tx.id),
        category: isTransfer ? 'transfer' : 'payment',
        ...(issue ? { issue } : {}),
      },
    });

  const repeat = repeatRoute(tx, meta.category, incoming);

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Transaction" />
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: 24 }]}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.hero}>
          <Text style={[styles.amount, { color: statusPresentation(tx.status).tone === 'pending' ? colors.warning : incoming ? colors.credit : colors.foreground }]}>
            {incoming ? '+' : '-'}
            {formatNaira(amount)}
          </Text>
          <Text style={[styles.heroName, { color: colors.foreground }]} numberOfLines={2}>
            {who}
          </Text>
          <Text style={[styles.heroDate, { color: colors.mutedForeground }]}>{formatWhen(tx.createdAt)}</Text>
          <View style={[styles.chip, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <Feather name={(meta.icon as keyof typeof Feather.glyphMap) ?? 'activity'} size={14} color={colors.foreground} />
            <Text style={[styles.chipText, { color: colors.foreground }]}>{categoryLabel(meta.category)}</Text>
          </View>
        </View>

        <TouchableOpacity
          activeOpacity={0.8}
          onPress={() => setTimelineOpen((v) => !v)}
          accessibilityRole="button"
          accessibilityState={{ expanded: timelineOpen }}
          style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}
          testID="tx-status-card"
        >
          <View style={styles.statusHead}>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={[styles.statusLabel, { color: statusTint }]}>{status.label}</Text>
              <Text style={[styles.statusLine, { color: colors.foreground }]}>{statusLine}</Text>
            </View>
            <Feather name={timelineOpen ? 'chevron-up' : 'chevron-down'} size={18} color={colors.mutedForeground} />
          </View>
          {timelineOpen ? (
            <View style={[styles.timeline, { backgroundColor: colors.background }]}>
              {timeline.map((step, i) => {
                const bad = i === timeline.length - 1 && failed;
                const dot = step.active ? colors.warning : step.done ? (bad ? colors.destructive : colors.credit) : colors.border;
                return (
                  <View key={step.label} style={styles.stepRow}>
                    <View style={styles.stepRail}>
                      <View style={[styles.stepDot, { backgroundColor: dot }]}>
                        {step.done ? (
                          <Feather name={step.active ? 'clock' : bad ? 'x' : 'check'} size={10} color={colors.background} />
                        ) : null}
                      </View>
                      {i < timeline.length - 1 ? (
                        <View style={[styles.stepLine, { borderColor: step.done ? colors.credit : colors.border }]} />
                      ) : null}
                    </View>
                    <Text style={[styles.stepLabel, { color: step.done ? colors.foreground : colors.mutedForeground }]}>
                      {step.label}
                    </Text>
                    <Text style={[styles.stepTime, { color: colors.mutedForeground }]}>
                      {i === 0 ? formatShort(tx.createdAt) : ''}
                    </Text>
                  </View>
                );
              })}
            </View>
          ) : null}
        </TouchableOpacity>

        {isTransfer && !incoming && !failed ? (
          <TouchableOpacity onPress={() => report('money_not_received')} accessibilityRole="button" testID="tx-not-received">
            <Text style={[styles.notReceived, { color: colors.foreground }]}>Recipient hasn&apos;t received the money?</Text>
          </TouchableOpacity>
        ) : null}

        <View style={[styles.card, styles.details, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <View style={styles.toRow}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={[styles.fieldLabel, { color: colors.mutedForeground }]}>{incoming ? 'From' : 'To'}</Text>
              <Text style={[styles.fieldValue, { color: colors.foreground }]}>{destination}</Text>
              {tx.counterpartyBank && tx.counterpartyName ? (
                <Text style={[styles.fieldSub, { color: colors.mutedForeground }]}>{tx.counterpartyName}</Text>
              ) : null}
            </View>
            {mark ? (
              <CounterpartyLogo spec={mark} size={44} />
            ) : (
              // Refunds, reversals and fees have no brand to show, so they get their type icon.
              <View
                style={[styles.typeIcon, { backgroundColor: `${colors.primaryFill}26` }]}
                testID="transaction-detail-type-icon"
              >
                <Feather name={(meta.icon as keyof typeof Feather.glyphMap) ?? 'activity'} size={20} color={colors.primaryFill} />
              </View>
            )}
          </View>
          {description ? <Field label="Description" value={description} colors={colors} /> : null}
          <Field label="Payment Method" value={meta.label} colors={colors} />
          {!!tx.counterpartyAccountNumber && (
            <Field
              label="Account Number"
              value={tx.counterpartyAccountNumber}
              colors={colors}
              onCopy={() => copy(tx.counterpartyAccountNumber!)}
            />
          )}
          {billFields?.map((f) => (
            <Field key={f.label} label={f.label} value={f.value} colors={colors} />
          ))}
          {!!displayReference && (
            <Field label="Transaction Reference" value={displayReference} colors={colors} onCopy={() => copy(displayReference)} />
          )}
          {!!tx.walletTransactionReference && (
            <Field
              label={displayReference ? 'Transaction ID' : 'Transaction Reference'}
              value={tx.walletTransactionReference}
              colors={colors}
              onCopy={() => copy(tx.walletTransactionReference)}
            />
          )}
        </View>

        <ViewFullReceipt receipt={receiptData()} />

        <Text style={[styles.sectionTitle, { color: colors.foreground }]}>More actions</Text>
        <TouchableOpacity
          style={[styles.card, styles.actionRow, { backgroundColor: colors.card, borderColor: colors.border }]}
          onPress={() => report()}
          accessibilityRole="button"
          testID="tx-report-issue"
        >
          <View style={[styles.actionIcon, { backgroundColor: colors.background }]}>
            <Feather name="bell" size={18} color={colors.destructive} />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={[styles.actionTitle, { color: colors.destructive }]}>Report an issue</Text>
            <Text style={[styles.actionSub, { color: colors.mutedForeground }]}>Report fraud or an error with this payment.</Text>
          </View>
          <Feather name="chevron-right" size={18} color={colors.mutedForeground} />
        </TouchableOpacity>
      </ScrollView>

      <View style={[styles.footer, { paddingBottom: bottomPad + 12, backgroundColor: colors.background, borderTopColor: colors.border }]}>
        <ShareReceipt
          receipt={receiptData()}
          captureRef={documentRef}
          label="Share receipt"
          containerStyle={styles.footerBtn}
        />
        {repeat ? (
          <TouchableOpacity
            style={[styles.repeatBtn, { backgroundColor: colors.card, borderColor: colors.border }]}
            onPress={() => router.push(repeat as never)}
            accessibilityRole="button"
            testID="tx-repeat"
          >
            <Text style={[styles.repeatText, { color: colors.foreground }]}>Repeat transaction</Text>
          </TouchableOpacity>
        ) : null}
      </View>

      {documentNode}
    </View>
  );
}

/** Where "Repeat transaction" goes: the same send or bill screen, filled where it can be. */
function repeatRoute(tx: Transaction, category: string, incoming: boolean): unknown {
  if (incoming) return null;
  if (category === 'transfer') {
    if (tx.counterpartyIsPulsePay && tx.counterpartyAccountNumber) {
      return { pathname: '/send-internal', params: { account: tx.counterpartyAccountNumber } };
    }
    if (tx.counterpartyAccountNumber) {
      return {
        pathname: '/send-external',
        params: {
          account: tx.counterpartyAccountNumber,
          ...(tx.counterpartyBank ? { bankName: tx.counterpartyBank } : {}),
          ...(tx.counterpartyName ? { name: tx.counterpartyName } : {}),
        },
      };
    }
    return null;
  }
  const screens: Record<string, string> = {
    airtime: '/airtime',
    data: '/data-plans',
    electricity: '/electricity',
    cable: '/cable',
  };
  return screens[category] ?? null;
}

function Field({
  label,
  value,
  colors,
  onCopy,
}: {
  label: string;
  value: string;
  colors: ReturnType<typeof useColors>;
  onCopy?: () => void;
}) {
  return (
    <View style={styles.field}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text style={[styles.fieldLabel, { color: colors.mutedForeground }]}>{label}</Text>
        <Text style={[styles.fieldValue, { color: colors.foreground }]} selectable>
          {value}
        </Text>
      </View>
      {onCopy ? (
        <TouchableOpacity onPress={onCopy} hitSlop={10} accessibilityRole="button" accessibilityLabel={`Copy ${label}`}>
          <Feather name="copy" size={18} color={colors.primary} />
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  typeIcon: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center' },
  flex: { flex: 1 },
  loader: { marginTop: 60 },
  content: { paddingHorizontal: 20, paddingTop: 4, gap: 14 },
  empty: { alignItems: 'center', gap: 10, paddingTop: 60, paddingHorizontal: 40 },
  emptyIcon: { width: 60, height: 60, borderRadius: 30, alignItems: 'center', justifyContent: 'center' },
  emptyTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 18 },
  emptyText: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', lineHeight: 20 },
  retry: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15, marginTop: 4 },
  hero: { alignItems: 'center', gap: 4, paddingTop: 8, paddingBottom: 4 },
  amount: { fontFamily: 'PlusJakartaSans_800ExtraBold', fontSize: 30, letterSpacing: 0 },
  heroName: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15, textAlign: 'center' },
  heroDate: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13.5 },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginTop: 10,
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  chipText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, overflow: 'hidden' },
  statusHead: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 16 },
  statusLabel: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 15 },
  statusLine: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 14, lineHeight: 20 },
  timeline: { marginHorizontal: 12, marginBottom: 12, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10 },
  stepRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 12, minHeight: 30 },
  stepRail: { alignItems: 'center', width: 18 },
  stepDot: { width: 18, height: 18, borderRadius: 9, alignItems: 'center', justifyContent: 'center' },
  stepLine: { width: 0, height: 14, borderLeftWidth: 2, borderStyle: 'dashed', marginVertical: 1 },
  stepLabel: { flex: 1, fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
  stepTime: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5 },
  notReceived: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14, textAlign: 'center', paddingVertical: 4 },
  details: { paddingHorizontal: 16, paddingVertical: 6 },
  toRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10 },
  field: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10 },
  fieldLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  fieldValue: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15, marginTop: 2 },
  fieldSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, marginTop: 2 },
  sectionTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 15, marginTop: 6 },
  actionRow: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14 },
  actionIcon: { width: 40, height: 40, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  actionTitle: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 15 },
  actionSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, marginTop: 2 },
  footer: { paddingHorizontal: 20, paddingTop: 12, gap: 10, borderTopWidth: StyleSheet.hairlineWidth },
  footerBtn: { width: '100%' },
  repeatBtn: { alignItems: 'center', justifyContent: 'center', paddingVertical: 15, borderRadius: 12, borderWidth: StyleSheet.hairlineWidth },
  repeatText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 15.5 },
});

export default function TransactionDetailScreenRoute() {
  return <TransactionDetailScreen key={useScreenInstance('/transaction-detail')} />;
}
