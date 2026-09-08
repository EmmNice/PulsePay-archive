import { forwardRef } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Feather } from '@expo/vector-icons';

import { useColors } from '@/hooks/useColors';
import { formatReceiptTimestamp, type ReceiptData } from '@/lib/receipt';

/**
 * The receipt, on screen, immediately after the thing it is a receipt for.
 *
 * ## What this replaces
 *
 * Every success screen in the product ended the same way: a tick, one sentence, and a Done
 * button. "Transfer Sent!" and "₦5,000.00 sent to ADAEZE OKONKWO" — no reference, no date, no
 * balance, nothing to keep. A customer who needed proof of the payment they had just made had to
 * leave the screen, open Transactions, find the row and tap into it, which is the one moment they
 * are least inclined to go looking for anything.
 *
 * ## Why it is the same shape as the exported document
 *
 * It is built from `ReceiptData` — the same description the PDF is rendered from — so what the
 * customer reads on screen and what lands in their downloads cannot disagree about the amount, the
 * recipient or the reference. It is also the view the image receipt is captured from, which is why
 * the ref is forwarded and why the wrapper sets `collapsable={false}`: without it Android may
 * flatten this view out of the native hierarchy as an optimisation and `captureRef` has nothing
 * left to photograph.
 *
 * Deliberately NOT a second copy of the transaction-detail card. That screen shows a status
 * timeline, a report-a-problem route and copyable fields — things that belong where a customer is
 * investigating a payment, not where they have just made one. Same document, less furniture.
 */
export const ReceiptCard = forwardRef<View, { data: ReceiptData }>(function ReceiptCard(
  { data },
  ref,
) {
  const colors = useColors();

  /*
   * ── The status colour, as a ground and an ink rather than one tint at 9% ─────
   *
   * "Completed" used to paint the tick and the pill green — `colors.success` when it
   * was green — which put a green disc and a green pill inside a coral card. Green is
   * not in the PulsePay palette, and a receipt is a document the customer keeps and
   * forwards, so it is the last surface that should look like a different product.
   * See the rule on `success` in `constants/colors.ts`.
   *
   * The success tone takes `accent` / `accentForeground`, a token pair built for
   * exactly this: coral ink on a coral surface with 5.84:1 in light mode and 7.14:1
   * in dark. It is NOT `${colors.success}18`, because with `success` now coral that
   * alpha paints a faint coral disc on the coral card — hue on hue.
   *
   * The other three tones keep their 9% wash: amber and red still mean amber and
   * red, and neither has a surface token of its own.
   */
  const { ground, ink } =
    data.statusTone === 'success'
      ? { ground: colors.accent, ink: colors.accentForeground }
      : data.statusTone === 'destructive'
        ? { ground: `${colors.destructive}18`, ink: colors.destructive }
        : data.statusTone === 'pending'
          ? { ground: `${colors.warning}18`, ink: colors.warning }
          : { ground: colors.muted, ink: colors.mutedForeground };

  return (
    <View ref={ref} collapsable={false} style={styles.capture}>
      <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
        <View style={[styles.icon, { backgroundColor: ground }]}>
          <Feather
            name={
              data.statusTone === 'success'
                ? 'check'
                : data.statusTone === 'destructive'
                  ? 'x'
                  : 'clock'
            }
            size={26}
            color={ink}
          />
        </View>

        {/*
          The amount, with the sign the direction implies. Money leaving is not written as a bare
          figure on a receipt — a customer scanning a stack of them reads the sign first.
        */}
        <Text style={[styles.amount, { color: colors.foreground }]}>
          {data.incoming ? '' : '-'}
          {data.amount}
        </Text>
        <Text style={[styles.title, { color: colors.mutedForeground }]}>{data.title}</Text>

        <View style={[styles.status, { backgroundColor: ground, borderColor: `${ink}33` }]}>
          <Text style={[styles.statusText, { color: ink }]}>{data.statusLabel}</Text>
        </View>

        <View style={[styles.rule, { backgroundColor: colors.border }]} />

        {/*
          The date and time are always present, and always first: a receipt with no timestamp is
          not usable as evidence of anything.
        */}
        <Row label="Date" value={formatReceiptTimestamp(data.createdAt)} colors={colors} />

        {data.rows.map((row) => (
          <Row key={`${row.label}-${row.value}`} label={row.label} value={row.value} colors={colors} />
        ))}

        {data.accountName ? (
          <Row label="From" value={data.accountName} colors={colors} />
        ) : null}

        {data.balanceAfter ? (
          <Row label="Balance after" value={data.balanceAfter} colors={colors} />
        ) : null}

        {/*
          The reference, set apart and monospaced.

          It is the one string on the page a customer will be asked to read back to somebody, and
          it is unreadable in a proportional face — `1`, `l` and `I` are the same glyph in most of
          them. Omitted entirely rather than printed empty when the row carries none: an invented
          or blank reference on a document used as proof is worse than no reference.
        */}
        {data.reference ? (
          <View style={styles.reference}>
            <Text style={[styles.referenceLabel, { color: colors.mutedForeground }]}>Reference</Text>
            <Text style={[styles.referenceValue, { color: colors.foreground }]} selectable>
              {data.reference}
            </Text>
          </View>
        ) : null}
      </View>
    </View>
  );
});

function Row({
  label,
  value,
  colors,
}: {
  label: string;
  value: string;
  colors: ReturnType<typeof useColors>;
}) {
  return (
    <View style={styles.row}>
      <Text style={[styles.rowLabel, { color: colors.mutedForeground }]}>{label}</Text>
      <Text style={[styles.rowValue, { color: colors.foreground }]} numberOfLines={2}>
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  /*
   * The capture wrapper takes the background colour, because a PNG of a card with a transparent
   * background renders on whatever is behind it in the recipient's chat — usually white, over
   * light text.
   */
  capture: { width: '100%' },
  card: { borderRadius: 20, borderWidth: 1, padding: 20, alignItems: 'center', gap: 6 },
  icon: {
    width: 56,
    height: 56,
    borderRadius: 28,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 4,
  },
  amount: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 30, letterSpacing: -0.6 },
  title: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13.5, textAlign: 'center' },
  /*
   * A hairline border, which the pill did not have.
   *
   * Without one the pill was a wash of colour with no edge, and against the card's
   * own tinted surface — both now in the coral family — it read as a smudge behind
   * the word rather than as a badge. The border is what makes it an object.
   */
  status: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    marginTop: 4,
    borderWidth: StyleSheet.hairlineWidth,
  },
  statusText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 11.5, letterSpacing: 0.3 },
  rule: { height: StyleSheet.hairlineWidth, width: '100%', marginVertical: 12 },
  row: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    width: '100%',
    gap: 16,
    paddingVertical: 5,
  },
  rowLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  rowValue: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 13,
    flexShrink: 1,
    textAlign: 'right',
  },
  reference: { alignItems: 'center', marginTop: 12, gap: 2 },
  referenceLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5, letterSpacing: 0.4 },
  referenceValue: { fontFamily: 'monospace', fontSize: 12 },
});
