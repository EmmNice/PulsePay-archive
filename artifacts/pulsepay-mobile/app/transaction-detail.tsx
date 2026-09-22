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
/*
 * The same parser the full receipt uses, so one transaction cannot describe itself two ways on two
 * screens. Returns `null` when the note is not a bill or vault narration, and nothing is rendered
 * in that case — no generated sentence reaches the customer.
 */
import { parsedBillFields } from '@/lib/receiptFields';
import { fullName } from '@/lib/profileLogic';
import { useAuth } from '@/context/AuthContext';
import { useAccountNumber } from '@/hooks/useAccountNumber';
import type { Transaction } from '@/lib/types';
import { useScreenInstance } from '@/hooks/useScreenInstance';

/** Maps the pure status tone to a palette colour. There is no `pending` token. */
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
  /*
   * What the image is photographed FROM, and this took two goes to get right.
   *
   * It was the summary card, on the reasoning that an image of the real view cannot drift from the
   * screen. True, and beside the point: the card is an APP SURFACE. Themed dark in dark mode, no
   * letterhead, no watermark, no document type, and missing fields the receipt carries. So
   * "Download → Image" handed over a screenshot of a phone UI while "Download → PDF" produced the
   * branded document — one button, two different artifacts. Reported as "why is the image download
   * not looking like the view receipt and the pdf format, the one with our logo on it".
   *
   * The first fix removed the capture from this screen and left the image only inside the
   * full-receipt modal. That was right about WHICH view to photograph and wrong about the cost:
   * "image option for download is no longer showing on the app", reported straight back. Correct
   * content is no use in a place nobody looks.
   *
   * So both: the sheet here offers PDF and Image again, and the Image is the DOCUMENT, taken from a
   * copy of `FullReceiptDocument` kept mounted off-screen for exactly this purpose. The modal keeps
   * its own share row too — see `useReceiptDocumentCapture` for why an off-screen mount is sound
   * where a hidden one would produce a blank image.
   */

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
   * The receipt, as data — from the shared builder.
   *
   * This was assembled inline here, which was reasonable while this was the only screen in the
   * product that could produce a receipt. It is not any more: the five bill success screens and
   * both transfer success screens now offer one too, and seven screens each composing their own
   * version of the same document is how a customer ends up with two PulsePay receipts for one
   * payment that disagree about which field holds the recipient.
   *
   * `buildTransactionReceipt` is that description, once, in `lib/receiptFromTransaction.ts`.
   */
  const receiptData = (): ReceiptData | null =>
    tx ? buildTransactionReceipt(tx, { accountName: fullName(user ?? {}) || null, accountNumber }) : null;

  /*
   * Called HERE, above the loading and not-found returns, because it is a hook and the rules of
   * hooks are not negotiable — an early return between the render and this call is how a screen
   * starts throwing "rendered fewer hooks than expected" on the error path only.
   *
   * It is safe this far up: `receiptData()` is null until the query resolves, and the hook renders
   * nothing at all for a null receipt.
   */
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

  /*
   * The note and the reference, cleaned for the customer.
   *
   * `note` is stripped of internal parentheticals like "(admin-approved)" — reported on a reversal
   * receipt. `publicGatewayRef` is the gateway reference ONLY when it is not one of PulsePay's
   * internal reconciliation keys (`XFER-REFUND-<id>` on a reversal was showing as "Reference"); when
   * it is internal this is null, so the wallet reference below claims the "Reference" label instead.
   * See `lib/customerFacing.ts`.
   */
  /*
   * `displayTitle` first, when the server sent one.
   *
   * It is the server's read-time cleaning of a cable/electricity note that was machine text
   * ("DSTV (dstv-padi-n4-400) for IUC: 2488624255"). Sent only when it differs from the note, so
   * the `??` fallback is the normal path for every other row — and it is also what keeps this
   * screen correct against a rolled-back server.
   */
  /*
   * A transfer note is written as `Bank transfer to NAME (1100011303) — rent`, so without this the
   * note republished in prose the account number the row above deliberately masks. Scoped to
   * transfers so an electricity meter or a cable smartcard — which the customer needs in full — is
   * left alone.
   */
  /*
   * The note, as LABELLED FIELDS — or not at all.
   *
   * `displayNote` used to live here, masked by `maskAccountsInTransferNote` and rendered as a
   * single "Note" row carrying the server's narration. It is gone: we do not print our own
   * generated sentence at the customer. See the comment at the render site.
   *
   * `null` for a note with no pattern, which renders nothing. The masking helper is therefore no
   * longer needed on this screen either — there is no free text left to mask, because the only
   * numbers that now reach the row are the ones a customer must be able to read in full (phone,
   * meter, smartcard) and the account number, which has its own row and its own masking above.
   */
  /*
   * `tx.note`, NOT `tx.displayTitle` — and this was a real bug, reported as "airtime no phone
   * number yet" after the rest of this worked.
   *
   * The route writes `Airtime top-up (MTN) for 08012345678`. The server also derives a tidied
   * `displayTitle` from it with `sanitizeProductTitle`, which re-spaces the product name:
   *
   *     note          Airtime top-up (MTN) for 08012345678     → parses
   *     displayTitle  Airtime Top Up (MTN) for 08012345678     → does NOT parse
   *
   * `top-up` became `Top Up`. The phone number is still in the string; the `AIRTIME` pattern simply
   * stopped matching the words in front of it, so the whole note fell through to "not a bill" and
   * the screen showed nothing. (The pattern now also accepts the spaced form — see `receiptFields.ts`
   * — but reading the right field is the actual fix.)
   *
   * `displayTitle` is the row's TITLE and is deliberately lossy: `counterparty.ts` says where it is
   * built that it "is lossy by design (it deletes the identifier clause), so writing it over `note`
   * would destroy information the reference/identifier fields do not carry". The identifier fields
   * are precisely what this parser produces, so it must read `note`, the audit text.
   *
   * The full receipt was right all along because `receiptFromTransaction` passes `tx.note` — which
   * is exactly why the receipt showed the number and this screen did not.
   */
  const billFields = parsedBillFields(sanitizeCustomerNote(tx.note), {
    meterToken: tx.meterToken,
  });
  const publicGatewayRef = customerGatewayReference(tx.gatewayTransactionReference);
  /*
   * The reference to put under "Reference".
   *
   * `tx.customerReference` is the server's single answer to that question (derived in
   * `withCounterparties`), and it is preferred because the previous fallback was
   * `walletTransactionReference` — a UUID. It rendered as `Reference  f5a58724-351a-4d6a-…`,
   * which is a correct identifier and a useless one: nobody reads thirty-six hex characters to
   * a support agent, and nobody matches one against their own records by eye.
   *
   * `publicGatewayRef` stays as the fallback so a response from an older server, or one where
   * enrichment failed and served raw rows, still shows the provider reference rather than
   * nothing. The wallet UUID is not lost either — it moves to "Transaction ID" below.
   */
  const displayReference = tx.customerReference ?? publicGatewayRef;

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
          Summary card and the detail rows, grouped for spacing only.

          This wrapper used to carry the capture ref and `collapsable={false}` with it. Both are
          gone: the image is taken from the full receipt document now, not from this card. The
          view stays because the `gap` is what separates the two cards on screen.
        */}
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
            {/*
              ── THE CAPTION NOW MATCHES THE NUMBER UNDER IT ──────────────────────────
              
              Reported as "why doesn't the total fee match", with two screenshots of the same
              transfer:
              
                this screen        Amount sent      − ₦150.00
                the receipt        Amount sent      − ₦100.00   (Fee ₦50, Total debited ₦150)
              
              Both said "Amount sent" and they disagreed by the fee. Nothing was miscalculated — the
              ₦150 is right and so is the ₦100. `amount` here is the LEDGER row's amount, which for a
              bank transfer is the whole debit including the fee, because that is what actually left
              the wallet. The receipt's figure is the amount that reached the recipient. Two different
              true facts under one label, and a customer comparing them can only conclude that one of
              them is wrong.
              
              Labelled for what the figure IS. An outgoing transaction's headline is the total that
              left the balance, so it says so; the receipt keeps the breakdown that explains it. A
              customer checking the two now reads ₦150 total against ₦100 + ₦50 and the arithmetic
              closes.
              
              "Amount received" is untouched: a credit carries no fee on this product, so the amount
              received and the amount that hit the balance are the same number.
            */}
            <Text style={[styles.amountCaption, { color: colors.mutedForeground }]}>
              {incoming ? 'Amount received' : 'Total debited'}
            </Text>
            <Text style={[styles.amount, { color: incoming ? colors.credit : colors.foreground }]}>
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
              /*
                Masked to the last four digits. This screen gets screenshotted and the beneficiary's
                name above already proves who was paid, so the whole number does not need to be on it.
                The COPY action still yields the full number: that is a deliberate action by the
                account holder on their own record, usually to pay the same person again, and it is
                not the passive exposure the masking is for.
              */
              value={maskTail(tx.counterpartyAccountNumber) ?? tx.counterpartyAccountNumber}
              colors={colors}
              onCopy={() => copy(tx.counterpartyAccountNumber!)}
            />
          )}
          {/*
            ── LABELLED FIELDS, NOT OUR SENTENCE ───────────────────────────────
            This was `<DetailRow label="Note" value={displayNote} />`, which printed the narration
            the server writes: `Note  Airtime top-up (MTN) for 08012345678`, or on a vault movement
            `Note  Auto-fund to vault: rent`.

            Every fact was in there and none of it was findable. Nobody scans a sentence for a phone
            number — they look down a column of labels. And the number topped up is the entire reason
            an airtime receipt exists, so it was the one thing the screen buried.

            `parsedBillFields` returns the same rows the full receipt uses — Network, Phone number,
            Meter number, Smartcard number, Package, Token, Vault — so the two surfaces cannot
            disagree about one transaction. It returns `null` when the note is not one of those
            narrations, and in that case NOTHING is shown: no auto-generated note reaches the
            customer. Type, the counterparty rows above, the amount, date, time and status already
            say what this was.

            `transferNote` stays. That one the customer typed.
          */}
          {billFields?.map((f) => (
            <DetailRow key={f.label} label={f.label} value={f.value} colors={colors} />
          ))}
          {!!tx.transferNote && <DetailRow label="Transfer note" value={tx.transferNote} colors={colors} />}
          {/*
            ── ONE "REFERENCE", AND IT MATCHES THE RECEIPT ────────────────────────
            
            These two rows read "Reference: 4fd17eda-7bcf-…" and "Gateway ref: PP0BJDQ7JYRDRX"
            for a transfer whose success screen said "Reference: PP-XFER-6". Three identifiers for
            one transfer, and the one labelled "Reference" was not the one on the receipt — so a
            customer quoting it to support quotes a value that does not appear on their own
            receipt.
            
            "Gateway ref" was also mislabelled. Since #493 that field carries PulsePay's OWN
            customer-facing reference, not the provider's, so the label named the wrong party.
            
            Now: the customer-facing reference is "Reference" — the same string the receipt
            prints — and the ledger UUID keeps its place as an honestly-labelled internal id
            rather than competing for the same name. Both stay copyable, because support asks
            for whichever it has indexed.
          */}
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
              /*
               * Only called "Reference" when there is no customer-facing one to claim the name,
               * which keeps a transaction that predates `public_reference` from losing its only
               * identifier. `publicGatewayRef` — not the raw gateway reference — so a reversal whose
               * only gateway reference is the internal `XFER-REFUND-<id>` shows its wallet reference
               * AS "Reference" rather than as a secondary "Transaction ID" under an internal key.
               */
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

        {/* Actions */}
        {/*
          The full receipt, from history too.

          This screen is where somebody lands when they need proof of a payment they made
          last week, and the reported case — "I can't show the person this one, I'll have to
          go home" — applies here as much as on the success screen. The card above is an
          app surface; this opens the document.
        */}
        <ViewFullReceipt receipt={receiptData()} />

        <View style={styles.actions}>
          {/*
            "Download receipt", not "Share receipt". The old label described the mechanism and the
            mechanism was the bug — the customer wanted a file, tapped something that said share,
            and got a paragraph of text. The sheet, the two formats, the in-flight labels and the
            cancelled-versus-failed distinction are now shared with every other receipt surface;
            see components/ShareReceipt.tsx.
          */}
          {/*
            Both formats, here on the main action — and the image is the document, not this screen.
            "View full receipt" above keeps its own share row as well; the two are the same two
            files, offered in the two places somebody might reasonably look for them.
          */}
          <ShareReceipt
            receipt={receiptData()}
            captureRef={documentRef}
            label="Download receipt"
            /* Half of the action row, alongside "Copy reference" — matching styles.actionBtn. */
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

      {/*
        The receipt document, mounted off-screen so the Image download has something to photograph.

        OUTSIDE the ScrollView deliberately. A view positioned 10,000px to the left of a scrolling
        container is exactly the kind of thing a platform is entitled to clip or recycle out of the
        drawn tree, and a clipped subject photographs as blank. As a sibling of the ScrollView it is
        laid out against the screen root, where nothing is clipping it.
      */}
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
  /*
   * Spacing only: the summary card and the detail rows below it, held 12 apart.
   *
   * This was `receiptCapture`, the area photographed for the PNG receipt, and the rename is the
   * point — nothing is photographed here any more, so a name implying a capture region would
   * invite somebody to point a ref at it again.
   */
  summaryGroup: { gap: 12 },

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
  amount:{ fontFamily: 'PlusJakartaSans_700Bold', fontSize: 28, letterSpacing: -0.5 },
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
  /* Mirrors `actionBtn`'s flex so the shared share button takes its half of the row. */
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

/*
 * ── FRESH ON RE-ENTRY ────────────────────────────────────────────────────────
 *
 * The screen above is unchanged; it is simply no longer the default export. The wrapper keys it on
 * `useScreenInstance`, so leaving the route discards the instance and coming back mounts a new one
 * with no leftover error, no half-filled form, no open sheet and no stale spinner.
 *
 * A remount rather than a reset function, because a reset function is a hand-maintained list of
 * fields and the day somebody adds one and forgets the list is the day the bug returns. See the
 * hook's docblock for why the trigger is route departure and not blur.
 */
export default function TransactionDetailScreenRoute() {
  return <TransactionDetailScreen key={useScreenInstance('/transaction-detail')} />;
}
