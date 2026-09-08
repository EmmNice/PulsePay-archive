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

/**
 * How often to ask whether a pending vend has resolved, and how many times.
 *
 * Five seconds matches the card-issuance poll on `create-card.tsx`, and 36 attempts is three
 * minutes — the window the pending copy itself promises ("usually completed within a few
 * minutes"). The cap exists because this screen has no natural end: a customer who leaves it open
 * would otherwise poll for as long as the app is foregrounded, and a vend still unresolved after
 * three minutes is one the reconciler owns, not one a screen should keep waiting for. When the cap
 * is reached the pending copy simply stays, which is still true.
 */
const RESOLUTION_POLL_MS = 5_000;
const RESOLUTION_POLL_LIMIT = 36;

/**
 * The outcome screen for a bill purchase.
 *
 * ## Why this is shared rather than four copies
 *
 * All four purchase screens — airtime, data, electricity, cable — had their own
 * hardcoded green panel reading "Airtime Sent!", "Data Activated!", "Payment
 * Successful!", "Subscription Renewed!". Every one of them was shown on any 2xx,
 * including a vend the telco had merely accepted. Four copies meant four places to
 * fix and four places for the next person to reintroduce it.
 *
 * Now the copy comes from `describePurchaseOutcome`, which is pure and tested, and
 * this component only decides how to draw it. A screen can no longer claim success
 * on its own initiative — it has to be handed an outcome that says so.
 *
 * ## The pending state is deliberately not alarming
 *
 * A tick would be a lie and a red cross would be worse: nothing has failed. Amber
 * with a clock, the fact that the wallet was debited, and the promise that a
 * failure self-corrects. The customer needs to know the money moved and that they
 * do not have to do anything.
 */
export function PurchaseResult({
  outcome,
  /**
   * The transaction the purchase produced, for the receipt.
   *
   * Every bill route answers with the freshly re-read ledger row (see `billPurchaseResponse` on the
   * server), so the reference, the timestamp, the amount and the narration are all already in the
   * response these screens receive — and every one of them was being thrown away. The screen showed
   * a tick and a sentence, and a customer who wanted proof of what they had just paid had to leave,
   * open Transactions, find the row and tap into it.
   *
   * Optional so a screen with nothing to show still renders, rather than a receipt being faked out
   * of what the screen happens to remember about the request.
   */
  transaction,
  /** Rendered under the body — the meter token, a reference, anything specific. */
  children,
}: {
  outcome: PurchaseOutcome;
  /*
   * `id` is widened in here rather than added to `ReceiptSource` because it is not a receipt
   * field — nothing on the printed document uses it. It is the key this screen polls with, and
   * every caller already passes the whole response row, which carries it.
   */
  transaction?: (ReceiptSource & { id?: number | null }) | null;
  children?: React.ReactNode;
}) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const owner = useReceiptOwner();
  const queryClient = useQueryClient();

  /*
   * ── WHY THIS SCREEN POLLS ───────────────────────────────────────────────────
   *
   * "Transaction in progress" was the last thing a customer ever saw for a vend the provider had
   * merely accepted. The screen rendered once, from the response, and never asked again — so a
   * payment that failed and was auto-refunded thirty seconds later still read as in progress until
   * the customer left, went to Transactions and found the refund. Two DStv payments did exactly
   * that on 2026-09-08, and the customer's only signal was money reappearing.
   *
   * Polling is enabled ONLY for a genuinely unresolved ledger row. A delivered vend has nothing to
   * wait for, and a row that already says `refunded` has already been described correctly by
   * `describePurchaseOutcome` — starting a poll for either would be a request that can only
   * confirm what is on screen.
   */
  const transactionId = transaction?.id ?? null;
  const unresolved =
    transactionId != null && !outcome.delivered && !isTerminalLedgerStatus(transaction?.status);

  const resolutionQ = useQuery<{ status?: string | null }>({
    queryKey: ['bill-resolution', transactionId],
    queryFn: () => api.get(`/api/transactions/${transactionId}`),
    enabled: unresolved,
    /*
     * `staleTime: 0` because the whole point is the freshest answer, and a cached row from the
     * transaction list would defeat it.
     */
    staleTime: 0,
    /*
     * Stop on a terminal status, and stop at the cap. `dataUpdateCount` counts successful fetches,
     * so a flaky network does not burn the budget on requests that never answered.
     */
    refetchInterval: (query) => {
      if (isTerminalLedgerStatus(query.state.data?.status)) return false;
      if (query.state.dataUpdateCount >= RESOLUTION_POLL_LIMIT) return false;
      return RESOLUTION_POLL_MS;
    },
    /*
     * A failed poll must never turn a successful purchase into an error screen. The pending copy is
     * already true; retrying quietly is the correct degradation.
     */
    retry: 2,
  });

  /*
   * `describeResolvedOutcome` reads `status` and deliberately NOT `providerStatus` — the two
   * endpoints use that key for different vocabularies, and the function's docblock explains why
   * confusing them would silently downgrade a delivered vend forever.
   */
  const resolved = unresolved
    ? describeResolvedOutcome(outcome.what, resolutionQ.data?.status)
    : null;
  const shown = resolved ?? outcome;

  /*
   * A resolution moved money: a refund credited the wallet, and either way the transaction list now
   * has a row with a different status. Without this the customer reads "refunded in full" here and
   * then sees the pre-refund balance on the dashboard they return to, which reads as the refund not
   * having happened.
   *
   * Keyed on the resolved title so it fires once per resolution rather than on every render.
   */
  useEffect(() => {
    if (!resolved) return;
    void queryClient.invalidateQueries({ queryKey: ['wallet'] });
    void queryClient.invalidateQueries({ queryKey: ['transactions'] });
  }, [resolved?.title, queryClient]);
  /*
   * The view the image receipt is captured from — the card the customer is looking at, not a
   * second rendering of it.
   */
  const receiptRef = useRef<View>(null);

  /*
   * ── The tick is brand coral, not green ──────────────────────────────────────
   *
   * This screen was a bright green disc and a bright green tick in a coral product.
   * It is the most memorable screen the app has — the moment a payment lands — and
   * it was the one place the brand disappeared entirely. Green is not in the
   * PulsePay palette; see the rule on `success` in `constants/colors.ts`.
   *
   * `accent` / `accentForeground` rather than a `${colors.success}18` wash. Now that
   * `success` is coral, that alpha would paint a faint coral disc on the coral-tinted
   * background — hue on hue, which is the exact defect `dashboardContrast` exists to
   * document. `accent` is a real surface token with real ink to go on it: 5.84:1 in
   * light mode, 7.14:1 in dark.
   */
  /*
   * ── A SOLID CORAL DISC, NOT A TINTED ONE ────────────────────────────────────
   *
   * The first pass at removing the green used `accent` as the disc and
   * `accentForeground` as the tick. Both pass contrast, and it looked weak: in dark
   * mode `accent` is #3B211D, a desaturated brown, so the most important moment in
   * the app was announced by a muddy circle with a pale salmon tick in it. It read
   * as a washed-out version of the green rather than as a brand colour.
   *
   * A solid fill in the brand coral with a WHITE tick is what the confirmation
   * screens of institutional apps actually do, and it is unambiguous: one saturated
   * shape, one high-contrast glyph, 4.27:1 in dark and 4.54:1 in light. `primaryFill`
   * rather than `primary` because it is the deeper of the two and it is already what
   * the product uses for a filled surface that carries white type.
   *
   * The pending tone keeps its tinted amber. That is deliberate — a solid amber disc
   * would carry the same visual weight as success, and "we are still confirming this"
   * should not look like an announcement.
   */
  const succeeded = shown.tone === 'success';
  const ground = succeeded ? colors.primaryFill : `${colors.warning}18`;
  const glyph = succeeded ? colors.primaryForeground : colors.warning;

  /*
   * Built only when the response actually carried a transaction, and built by the SAME function the
   * transaction-detail screen uses. That is what makes a receipt shared from here and one shared
   * from history the same document rather than two documents about one payment.
   */
  const receipt = transaction ? buildTransactionReceipt(transaction, owner) : null;

  return (
    /*
     * ── THIS SCROLLS, AND THAT IS NOT A REFINEMENT ──────────────────────────────
     *
     * It was a fixed `View` with `flex: 1`, no scroll container, and no bottom
     * padding of any kind. Once a receipt card was added to this screen the content
     * became taller than the viewport, and the thing that fell off the bottom was
     * the Done button. The customer reached the end of a successful payment and had
     * no way forward — the only exit was the system back gesture, on a screen whose
     * entire job is to end a flow.
     *
     * On a 780dp-tall device the stack measures roughly: 84 top inset and offset,
     * 84 disc, 28 heading, 63 of body, ~419 of receipt card, ~44 for the share
     * link, 60 for the button — about 800dp of content. The button was the last
     * child, so it was the first thing lost.
     *
     * `flexGrow: 1` on the content keeps the short case — a pending outcome with no
     * receipt — filling the screen instead of clustering at the top, and
     * `Math.max(insets.bottom, 12) + 16` is the house pattern: the inset covers the
     * Android navigation bar, and the floor covers a device that reports none, where
     * a button flush to the edge still reads as clipped.
     */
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
          {/*
            ── The full receipt is one tap away ──────────────────────────────────────
            The card above is a summary, and the case it cannot serve was named plainly:
            standing at a counter, a customer needs to SHOW somebody a document, and the
            only complete version used to be the exported PDF — share sheet, file manager,
            PDF viewer, with somebody waiting.

            `ViewFullReceipt` also owns the image export, because `exportReceiptImage`
            captures a ref: pointing it at this compact card meant "download" handed over
            the summary. Inside the sheet the full document is what is on screen, so the
            picture is what the customer was just showing somebody.

            The link here stays for the PDF, which was always the full document. No
            `captureRef` is passed, so the format sheet honestly offers the document alone.
          */}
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
  /*
   * The disc, the heading and the body sentence moved to `SuccessHeader`, which the two
   * transfer screens now share. Their styles went with them rather than being left here as
   * dead entries for somebody to copy back onto a local copy of the same thing.
   */
  action: { marginTop: 12, width: '84%' },
  /* Full width, unlike the buttons: a receipt with 16% of the screen cut off each side reads as
     cramped, and the rows have two columns to fit. */
  receipt: { width: '100%', marginTop: 14, gap: 2 },
});
