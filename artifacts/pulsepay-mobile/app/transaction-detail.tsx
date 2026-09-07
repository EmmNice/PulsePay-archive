import React, { useRef, useState } from 'react';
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
import { exportReceiptImage, exportReceiptPdf } from '@/lib/receiptExport';
import { OptionSheet } from '@/components/OptionSheet';
import type { ReceiptData } from '@/lib/receipt';
import { receiptFieldsFromNote } from '@/lib/receiptFields';
import { fullName } from '@/lib/profileLogic';
import { useAuth } from '@/context/AuthContext';
import { useAccountNumber } from '@/hooks/useAccountNumber';
import type { Transaction } from '@/lib/types';

/** Maps the pure status tone to a palette colour. There is no `pending` token. */
function toneColor(tone: StatusTone, colors: ReturnType<typeof useColors>): string {
  switch (tone) {
    case 'success':
      return colors.success;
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

export default function TransactionDetailScreen() {
  const colors = useColors();
  const { bottomPad } = useScreenLayout();
  const { id } = useLocalSearchParams<{ id: string }>();
  const { user } = useAuth();
  const { accountNumber } = useAccountNumber();
  /*
   * The view captured for the PNG receipt.
   *
   * Deliberately the summary card the customer is already looking at, rather than a second
   * hidden rendering: an image built from a separate template can drift from the screen, and
   * the whole appeal of the image is that it shows exactly what they just saw.
   */
  const receiptCardRef = useRef<View>(null);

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

  /**
   * The receipt, as data. One description used by the PDF, the PNG and the plain-text copy,
   * so three artifacts of the same transaction cannot disagree about the amount.
   */
  const receiptData = (): ReceiptData | null => {
    if (!tx) return null;
    const meta = classifyTransaction(tx);
    const status = statusPresentation(tx.status);
    return {
      /*
       * The counterparty, matching the list row and the detail header.
       *
       * Was `meta.label`, so an exported receipt read "Transfer sent" with the recipient's name
       * nowhere on a document whose entire purpose is to prove who was paid.
       */
      title: txTitle(tx),
      amount: formatNaira(parseAmount(tx.amount)),
      incoming: meta.direction === 'in',
      statusLabel: status.label,
      statusTone: status.tone,
      reference: tx.walletTransactionReference ?? null,
      createdAt: tx.createdAt,
      accountName: fullName(user ?? {}) || null,
      accountNumber: accountNumber ?? null,
      /*
       * The resulting balance, when the row records one.
       *
       * Real data that the receipt never used. It is the figure somebody checks a receipt
       * against, and omitted rather than guessed when an older row has no
       * `availableBalanceAfter` — a balance we are not certain of, printed on a document used as
       * evidence, is worse than no balance at all.
       */
      balanceAfter: tx.availableBalanceAfter
        ? formatNaira(parseAmount(tx.availableBalanceAfter))
        : null,
      /*
       * ONLY what the document's header cannot already say.
       *
       * These rows used to repeat Type, Date, Time, Status and Amount — five of eight rows
       * restating what the receipt prints at the top in larger type. Printing a fact twice is
       * the clearest sign nobody composed the page, and it pushed the details that were
       * actually unique to this transaction below the fold.
       */
      rows: [
        /*
         * The counterparty's account, when the row has one.
         *
         * `accountName`/`accountNumber` above are the CUSTOMER'S own — the receipt's "from". These
         * are the "to", which a bank receipt is not a bank receipt without. Absent for rows with no
         * counterparty rather than printed empty.
         */
        ...(tx.counterpartyBank ? [{ label: 'Destination bank', value: tx.counterpartyBank }] : []),
        ...(tx.counterpartyAccountNumber
          ? [{ label: 'Destination account', value: tx.counterpartyAccountNumber }]
          : []),
        /*
         * The note, broken into real fields.
         *
         * A data receipt used to carry one row reading `Note: Data bundle (GLO 1GB · 30 days)
         * for 08012345678`. Every fact was present and none of it was usable — and the number
         * that was topped up, which is the whole point of the receipt, was the least prominent
         * thing on it. `receiptFieldsFromNote` yields Network, Data plan and Phone number, and
         * hands the raw note back under `Details` if it cannot parse it, so nothing is ever
         * silently lost.
         */
        ...receiptFieldsFromNote(tx.note),
        ...(tx.transferNote ? [{ label: 'Transfer note', value: tx.transferNote }] : []),
        ...(tx.gatewayTransactionReference
          ? [{ label: 'Gateway reference', value: tx.gatewayTransactionReference }]
          : []),
      ],
    };
  };

  /*
   * A real file, and the customer chooses which kind.
   *
   * "Share receipt" used to call Share.share({ message }) with five lines of text: the
   * Android sheet said "Sharing text", nothing landed in Downloads, and nothing could be
   * attached to an email. A receipt is evidence — for a dispute, an expense claim, a
   * landlord — and pasted text is not evidence.
   *
   * PDF and PNG rather than one of them, because they are wanted for different things: the
   * PDF is the document you attach or file, the PNG is what actually gets sent on WhatsApp.
   */
  const [exporting, setExporting] = useState<null | 'pdf' | 'png'>(null);

  const runExport = async (kind: 'pdf' | 'png') => {
    const data = receiptData();
    if (!data || exporting) return;
    setExporting(kind);
    try {
      const result =
        kind === 'pdf'
          ? await exportReceiptPdf(data)
          : await exportReceiptImage(receiptCardRef, data);
      if (!result.ok && result.reason !== 'CANCELLED') {
        // Surfaced rather than swallowed: silence after tapping "Download" is
        // indistinguishable from the old bug this replaces.
        Alert.alert('Could not save the receipt', result.message);
      } else if (result.ok) {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      }
    } finally {
      setExporting(null);
    }
  };

  /*
   * A PulsePay sheet, not the platform's dialog.
   *
   * This was `Alert.alert` with three buttons, which on Android renders a grey slab with
   * system-teal capitalised text in a typeface the app uses nowhere else. On the screen where
   * somebody saves proof of a payment it looked like another application had taken over.
   *
   * The options also now say what they are FOR. "PDF document" and "Image (PNG)" describe file
   * formats; what a customer is actually choosing between is the thing they attach to a dispute
   * and the thing they send on WhatsApp.
   */
  const [formatSheet, setFormatSheet] = useState(false);

  const shareReceipt = () => {
    if (!receiptData()) return;
    setFormatSheet(true);
  };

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

  const failed = status.tone === 'destructive';
  /*
   * Derived from the RAW status, not the tone.
   *
   * The tone collapses `pending` and `processing` into one value, so computing the
   * strip from it rendered "Processing" as not-started for a transaction that was
   * literally in `processing` — the badge said Pending and the strip said nothing
   * had begun. See `transactionTimeline`.
   */
  const timeline = transactionTimeline(tx.status);

  return (
    <View style={[styles.flex, { backgroundColor: colors.background }]}>
      <ScreenHeader title="Transaction details" />
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: bottomPad + 32 }]}
        showsVerticalScrollIndicator={false}
      >
        {/*
          Summary card — also the view captured for the PNG receipt.
          `collapsable={false}` is required for react-native-view-shot on Android: without
          it the platform may flatten this view out of the native hierarchy as an
          optimisation, and captureRef then has nothing to capture.
        */}
        <View ref={receiptCardRef} collapsable={false} style={styles.receiptCapture}>
        <View
          style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}
        >
          <View style={[styles.cardTop, { borderBottomColor: colors.border }]}>
            <View style={styles.cardTopLeft}>
              <View
                style={[
                  styles.typeIcon,
                  { backgroundColor: incoming ? `${colors.success}18` : `${colors.destructive}18` },
                ]}
              >
                <Feather
                  name={(meta.icon as keyof typeof Feather.glyphMap) ?? 'activity'}
                  size={20}
                  color={incoming ? colors.success : colors.destructive}
                />
              </View>
              <View style={styles.typeText}>
                {/*
                  The counterparty, matching the list row exactly.
                  ─────────────────────────────────────────────────────────────
                  This was `meta.label` — "Transfer sent" — above the narration. So the list said
                  "carry buy airtime" and the detail said "Transfer sent", and neither said who was
                  paid. `txTitle` is the single source for both surfaces, which is what stops them
                  disagreeing about the same row.
                */}
                <Text style={[styles.typeLabel, { color: colors.foreground }]} numberOfLines={1}>
                  {txTitle(tx)}
                </Text>
                <Text style={[styles.typeSub, { color: colors.mutedForeground }]} numberOfLines={1}>
                  {/*
                    The category and the type, NOT the narration.
                    The note has its own labelled row further down — see the Details card. Repeating
                    it here as an unlabelled subtitle is what made it look like the row's identity
                    rather than a remark about it.
                  */}
                  {categoryLabel(meta.category)} · {meta.label}
                </Text>
              </View>
            </View>
            <View style={[styles.statusBadge, { backgroundColor: `${statusTint}18` }]}>
              <Text style={[styles.statusText, { color: statusTint }]}>{status.label}</Text>
            </View>
          </View>

          {/* Amount */}
          <View style={[styles.amountBlock, { borderBottomColor: colors.border }]}>
            <Text style={[styles.amountCaption, { color: colors.mutedForeground }]}>
              {incoming ? 'Amount received' : 'Amount sent'}
            </Text>
            <Text style={[styles.amount, { color: incoming ? colors.success : colors.foreground }]}>
              {incoming ? '+' : '-'}
              {formatNaira(amount)}
            </Text>
          </View>

          {/* Timeline */}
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
                  {/*
                    Three visual states, not two. A step that is IN PROGRESS gets a
                    clock rather than a tick: ticking it would claim the provider had
                    answered, and leaving it empty is what made an in-flight purchase
                    look untouched.
                  */}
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

        {/*
          Detail rows — INSIDE the captured wrapper above, deliberately.

          These were a sibling of the capture target, so the PNG receipt contained the
          amount and status but not the reference, the gateway reference, the date or the
          time. A customer choosing "Image" got an artefact with no date and no reference
          on it — unusable as proof of payment, which is the only reason to download one.
          The PDF path was always complete because it renders from `receiptData()` rather
          than photographing the screen.
        */}
        <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
          <DetailRow label="Type" value={meta.label} colors={colors} />
          {/*
            The counterparty, as labelled rows.
            ───────────────────────────────────────────────────────────────────
            This is the DETAIL view, so the narration below is welcome here — it is what the customer
            called the payment, and it belongs beside the facts rather than in front of them. What was
            missing was the facts: who, which bank, which account.
          */}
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
              value={tx.counterpartyAccountNumber}
              colors={colors}
              onCopy={() => copy(tx.counterpartyAccountNumber!)}
            />
          )}
          {!!tx.note && <DetailRow label="Note" value={tx.note} colors={colors} />}
          {!!tx.transferNote && <DetailRow label="Transfer note" value={tx.transferNote} colors={colors} />}
          {!!tx.walletTransactionReference && (
            <DetailRow
              label="Reference"
              value={tx.walletTransactionReference}
              colors={colors}
              onCopy={() => copy(tx.walletTransactionReference)}
            />
          )}
          {!!tx.gatewayTransactionReference && (
            <DetailRow
              label="Gateway ref"
              value={tx.gatewayTransactionReference}
              colors={colors}
              onCopy={() => copy(tx.gatewayTransactionReference!)}
            />
          )}
          <DetailRow label="Date" value={formatDateLong(tx.createdAt)} colors={colors} />
          <DetailRow label="Time" value={formatTime(tx.createdAt)} colors={colors} />
          <DetailRow label="Status" value={status.label} colors={colors} />
          <DetailRow label="Amount" value={formatNaira(amount)} colors={colors} last />
        </View>
        </View>

        {/* Actions */}
        <View style={styles.actions}>
          <TouchableOpacity
            style={[styles.actionBtn, { backgroundColor: colors.card, borderColor: colors.border }]}
            onPress={shareReceipt}
            disabled={!!exporting}
            accessibilityRole="button"
            accessibilityLabel="Download receipt"
            testID="button-download-receipt"
          >
            {exporting ? (
              <ActivityIndicator size="small" color={colors.foreground} />
            ) : (
              <Feather name="download" size={16} color={colors.foreground} />
            )}
            {/*
              "Download receipt", not "Share receipt". The old label described the mechanism
              and the mechanism was the bug — the customer wanted a file, tapped something
              that said share, and got a paragraph of text.
            */}
            <Text style={[styles.actionText, { color: colors.foreground }]}>
              {exporting === 'pdf' ? 'Preparing PDF…' : exporting === 'png' ? 'Preparing image…' : 'Download receipt'}
            </Text>
          </TouchableOpacity>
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

        {/*
          Report a problem — on every transaction, not only failed ones. A
          successful-looking transfer the recipient never received is the single
          most common complaint, so it must be reportable from here. The support
          create screen loads and attaches the transaction itself.
        */}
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

      <OptionSheet
        visible={formatSheet}
        onDismiss={() => setFormatSheet(false)}
        title="Save this receipt"
        subtitle="Both carry the full details and the reference."
        testID="sheet-receipt-format"
        options={[
          {
            key: 'pdf',
            icon: 'file-text',
            label: 'PDF document',
            description: 'Best for a dispute, an expense claim or email',
            onPress: () => void runExport('pdf'),
          },
          {
            key: 'png',
            icon: 'image',
            label: 'Image',
            description: 'Best for WhatsApp or saving to your photos',
            onPress: () => void runExport('png'),
          },
        ]}
      />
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
  /*
   * The area photographed for the PNG receipt: the summary card AND the detail rows.
   * `gap` keeps the two cards visually separate in the export the same way they are on
   * screen. No background colour is set here — the screen's own background shows
   * through, which is what makes the capture look like the screen rather than a crop.
   */
  receiptCapture: { gap: 12 },

  flex: { flex: 1 },
  loader: { marginTop: 60 },
  content: { paddingHorizontal: 20, paddingTop: 4, gap: 16 },
  empty: { alignItems: 'center', gap: 10, paddingTop: 60, paddingHorizontal: 40 },
  emptyIcon: { width: 60, height: 60, borderRadius: 30, alignItems: 'center', justifyContent: 'center' },
  emptyTitle: { fontFamily: 'Outfit_700Bold', fontSize: 18 },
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
  typeLabel: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
  typeSub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5 },
  statusBadge: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 20 },
  statusText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12 },
  amountBlock: { alignItems: 'center', paddingVertical: 20, borderBottomWidth: StyleSheet.hairlineWidth, gap: 4 },
  amountCaption: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12 },
  amount: { fontFamily: 'Outfit_700Bold', fontSize: 28, letterSpacing: -0.5 },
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
