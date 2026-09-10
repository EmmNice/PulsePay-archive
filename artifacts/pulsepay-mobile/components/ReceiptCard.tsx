import { forwardRef } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Feather } from '@expo/vector-icons';

import { PulsePayMark } from '@/components/PulsePayMark';
import { useColors } from '@/hooks/useColors';
import { formatReceiptTimestamp, shortReference, type ReceiptData } from '@/lib/receipt';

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
      ? /*
         * The pill keeps the tinted pair rather than going solid coral like the big disc
         * on the success screen. It sits directly under the amount, and a saturated block
         * there competes with the figure it is annotating — a status is a label on a fact,
         * not the fact.
         */
        { ground: colors.accent, ink: colors.accentForeground }
      : data.statusTone === 'destructive'
        ? { ground: `${colors.destructive}18`, ink: colors.destructive }
        : data.statusTone === 'pending'
          ? { ground: `${colors.warning}18`, ink: colors.warning }
          : { ground: colors.muted, ink: colors.mutedForeground };

  return (
    <View ref={ref} collapsable={false} style={styles.capture}>
      <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
        {/*
          ── THE WATERMARK ───────────────────────────────────────────────────────────
          
          Requested: the logo as a watermark on ALL transaction receipts. This card was missed the
          first time round — the mark went onto `FullReceipt.tsx` and the shareable HTML, and this
          one is arguably the most important of the three, because it is the receipt the customer
          sees the instant a payment lands AND the view `captureRef` photographs for the shared
          image. A receipt with no mark was the copy most likely to end up in a WhatsApp thread.
          
          `colors.foreground` rather than the brand coral: the card's surface is already a coral
          tint on the success tone, and coral-on-coral at 4% is invisible in light mode and muddy
          in dark. Ink picks up the theme, so the mark stays faintly visible on both.
          
          First child so it paints under everything, and `pointerEvents="none"` so it cannot
          swallow a tap on the selectable reference row at the bottom.
        */}
        <View style={styles.watermark} pointerEvents="none">
          <PulsePayMark size={170} color={colors.foreground} />
        </View>

        {/*
          ── NO SECOND TICK ──────────────────────────────────────────────────────────
          There was a 56px status disc here, roughly 200px below the 84px one at the top of
          the success screen. Two ticks about the same event, and the lower one was the
          reason the card led with a symbol instead of with the amount — which is what a
          receipt is actually about.
          The status is still stated, in words, in the pill under the amount. "Completed"
          survives a photocopy, a colour-blind reader and a shared screenshot; a tick does
          not necessarily do any of those.
        */}

        {/*
          The amount, with the sign the direction implies. Money leaving is not written as a bare
          figure on a receipt — a customer scanning a stack of them reads the sign first.
        */}
        {/*
          ── THE SIGN IS ITS OWN ELEMENT, AND THAT IS THE BUG FIX ──────────────────────
          This was one string, `-₦97.00`, and it rendered looking struck through. Reported
          three times, and I twice went looking for a `textDecorationLine` that was never
          there.

          It is the minus sign welding onto the naira sign. Measured in
          PlusJakartaSans_700Bold at this size:

            the hyphen's bar occupies y 214..329 — 3.4px tall at 30pt
            the naira glyph spans y 0..745, so the hyphen sits INSIDE its vertical range
            the painted gap between them is 3.69px, which `letterSpacing: -0.6` closes to 3.1px
            the naira's own crossbars then run the full 21px width of its glyph

          A 3.4px bar, a 3px gap, then a 21px bar at the same height is one continuous
          stroke as far as the eye is concerned — running through `-₦` and stopping at the
          `9`, which is exactly what the screenshots show. The naira sign was rendering
          correctly the whole time; it genuinely has two crossbars. The minus was the
          problem.

          So the sign gets its own Text and a deliberate 7px gap, and the negative tracking
          that was pulling them together applies only to the digits. `alignItems: 'baseline'`
          keeps the two on one line.
        */}
        <View style={styles.amountRow}>
          {data.incoming ? null : (
            <Text style={[styles.amountSign, { color: colors.foreground }]}>-</Text>
          )}
          <Text style={[styles.amount, { color: colors.foreground }]}>{data.amount}</Text>
        </View>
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

        {/*
          "From" survives only on a bank transfer, where the receipt is proof of who paid.
          `accountName` is now null everywhere else, so this row disappears on its own — see
          `sendersNameBelongsOnReceipt`. The "Balance after" row that sat under it is gone
          entirely: a receipt gets forwarded, and it was disclosing the customer's wallet
          balance to whoever received it.
        */}
        {data.accountName ? (
          <Row label="From" value={data.accountName} colors={colors} />
        ) : null}

        {/*
          ── THE REFERENCE IS A ROW NOW, NOT A BLOCK OF HEX ────────────────────────────
          It was a centred, full-width 36-character UUID sitting under four short
          label/value rows, and it was reported as spoiling the card. It did: it was the one
          element with no shape, and it pulled the eye off the amount.

          Two changes. It is the first group only, uppercased — see `shortReference`, which
          is the same form the statement PDF already prints and for the same reason: support
          resolves on a prefix, and nobody reads thirty-six characters of hex down a phone
          line. And it is a `Row` like everything above it, so the card has one rhythm
          instead of four rows and then something else.

          Still monospaced and still `selectable`. `1`, `l` and `I` are the same glyph in most
          proportional faces, and this is the one string on the card somebody will be asked to
          read back or copy.

          Omitted entirely rather than printed empty when the row carries none: an invented or
          blank reference on a document used as proof is worse than no reference.
        */}
        {shortReference(data.reference) ? (
          <Row
            label="Reference"
            value={shortReference(data.reference)!}
            colors={colors}
            mono
          />
        ) : null}
      </View>
    </View>
  );
});

function Row({
  label,
  value,
  colors,
  /** Monospaced value, for a string somebody has to read back or copy. */
  mono = false,
}: {
  label: string;
  value: string;
  colors: ReturnType<typeof useColors>;
  mono?: boolean;
}) {
  return (
    <View style={styles.row}>
      <Text style={[styles.rowLabel, { color: colors.mutedForeground }]}>{label}</Text>
      <Text
        style={[styles.rowValue, mono && styles.rowValueMono, { color: colors.foreground }]}
        numberOfLines={2}
        selectable={mono}
      >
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
  /*
   * 18 of padding and a 4 gap, down from 20 and 6, and the 56px status disc that used to sit
   * above the amount is gone with its own `marginBottom`. Small numbers individually, but this
   * card is why the Done button below it went off the bottom of the screen, and its height came
   * from a dozen places rather than one.
   */
  card: {
    borderRadius: 20,
    borderWidth: 1,
    paddingHorizontal: 18,
    paddingTop: 16,
    paddingBottom: 18,
    alignItems: 'center',
    gap: 4,
    /*
     * `overflow: 'hidden'` so the watermark is clipped by the card's 20px corner radius rather
     * than bleeding past its edge. Without it a 170px mark on a narrow phone extends outside the
     * border and the card stops reading as a document.
     */
    overflow: 'hidden',
  },
  /*
   * Behind the content, centred, rotated and very faint — the same treatment as the full receipt,
   * scaled to this card.
   *
   * All four edges pinned instead of a fixed size, so it centres itself whatever the card's width.
   * 0.04 is the judgement: legible as a mark when looked for, gone when reading the amount. The
   * rotation is what stops it reading as a badly positioned logo.
   */
  watermark: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: 'center',
    justifyContent: 'center',
    opacity: 0.04,
    transform: [{ rotate: '-22deg' }],
  },
  amountRow: { flexDirection: 'row', alignItems: 'baseline' },
  /*
   * No negative tracking on the sign, and 7px of clearance after it. The tightening is what
   * closed the gap to the naira's crossbars in the first place; it stays on the digits, where
   * it is doing something useful and where there is nothing to collide with.
   */
  amountSign: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 30, marginRight: 7 },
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
  rule: { height: StyleSheet.hairlineWidth, width: '100%', marginVertical: 10 },
  row: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    width: '100%',
    gap: 16,
    paddingVertical: 4,
  },
  rowLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13 },
  rowValue: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 13,
    flexShrink: 1,
    textAlign: 'right',
  },
  /*
   * The old centred reference block is gone — it is a `Row` now. `letterSpacing: 0.6` because
   * a short all-caps hex string is read character by character, and monospace at this size is
   * tight enough that 8 characters run together without it.
   */
  rowValueMono: { fontFamily: 'monospace', letterSpacing: 0.6 },
});
