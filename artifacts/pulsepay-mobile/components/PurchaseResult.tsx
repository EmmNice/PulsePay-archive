import { StyleSheet, Text, View } from 'react-native';
import { useRef } from 'react';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { Button } from './Button';
import { ReceiptCard } from './ReceiptCard';
import { ShareReceipt } from './ShareReceipt';
import { useReceiptOwner } from '@/hooks/useReceiptOwner';
import { buildTransactionReceipt, type ReceiptSource } from '@/lib/receiptFromTransaction';
import type { PurchaseOutcome } from '@/lib/purchaseOutcome';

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
  transaction?: ReceiptSource | null;
  children?: React.ReactNode;
}) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const owner = useReceiptOwner();
  /*
   * The view the image receipt is captured from — the card the customer is looking at, not a
   * second rendering of it.
   */
  const receiptRef = useRef<View>(null);

  const accent = outcome.tone === 'success' ? colors.success : colors.warning;

  /*
   * Built only when the response actually carried a transaction, and built by the SAME function the
   * transaction-detail screen uses. That is what makes a receipt shared from here and one shared
   * from history the same document rather than two documents about one payment.
   */
  const receipt = transaction ? buildTransactionReceipt(transaction, owner) : null;

  return (
    <View style={[styles.wrap, { backgroundColor: colors.background, paddingTop: insets.top + 60 }]}>
      <View style={[styles.icon, { backgroundColor: `${accent}18` }]}>
        <Feather
          name={outcome.tone === 'success' ? 'check-circle' : 'clock'}
          size={44}
          color={accent}
        />
      </View>

      <Text style={[styles.title, { color: colors.foreground }]}>{outcome.title}</Text>
      <Text style={[styles.body, { color: colors.mutedForeground }]}>{outcome.body}</Text>

      {receipt ? (
        <View style={styles.receipt}>
          <ReceiptCard ref={receiptRef} data={receipt} />
          <ShareReceipt receipt={receipt} captureRef={receiptRef} variant="link" />
        </View>
      ) : null}

      {children}

      {outcome.showHistoryHint ? (
        <Button
          title="View in history"
          variant="outline"
          onPress={() => router.replace('/transactions')}
          style={styles.action}
        />
      ) : null}

      <Button
        title="Done"
        variant={outcome.showHistoryHint ? 'ghost' : 'primary'}
        onPress={() => router.replace('/(tabs)')}
        style={styles.action}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { flex: 1, alignItems: 'center', paddingHorizontal: 28, gap: 10 },
  icon: {
    width: 84,
    height: 84,
    borderRadius: 42,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 6,
  },
  title: { fontFamily: 'Outfit_700Bold', fontSize: 23, letterSpacing: -0.4, textAlign: 'center' },
  body: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 14,
    lineHeight: 21,
    textAlign: 'center',
  },
  action: { marginTop: 12, width: '84%' },
  /* Full width, unlike the buttons: a receipt with 16% of the screen cut off each side reads as
     cramped, and the rows have two columns to fit. */
  receipt: { width: '100%', marginTop: 14, gap: 2 },
});
