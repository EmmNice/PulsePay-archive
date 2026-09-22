import { forwardRef, useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';

import { PulsePayMark } from '@/components/PulsePayMark';
import { ShareReceipt } from '@/components/ShareReceipt';
import {
  formatReceiptTimestamp,
  groupReferenceForDisplay,
  RECEIPT_TAGLINE,
  type ReceiptData,
} from '@/lib/receipt';

/**
 * The complete receipt, on screen, as a document.
 *
 * ## Why this exists
 *
 * The card on the success screen is a summary — six rows and a short reference — and that was
 * deliberate: it had grown taller than the screen and was pushing the Done button off the
 * bottom. But the owner named the case the summary cannot serve:
 *
 *   "if I go to buy something I can't show the person this one, I will have to go home to
 *    view the full one"
 *
 * That is the whole purpose of a receipt. Standing at a counter, the customer needs to show
 * somebody a document, and the only complete version was the exported PDF — which means the
 * share sheet, a file manager and a PDF viewer, at the exact moment they have somebody
 * waiting. A receipt you have to go home to read is not a receipt.
 *
 * So the full receipt is one tap away and renders instantly, with everything on it: the
 * letterhead, the amount, every field, the sender, the FULL reference, and a line saying what
 * kind of document it is.
 *
 * ## Why it is light even in dark mode
 *
 * Deliberate, and not an oversight. This is the one surface in the app that is a DOCUMENT
 * rather than a screen, and it is held up to a stranger or photographed. A white sheet reads
 * as a receipt at a glance; the same content on a dark app background reads as a phone screen
 * somebody is showing you, which is exactly the ambiguity a receipt has to avoid. It also
 * matches the exported PDF, so the thing shown at the counter and the thing emailed later are
 * recognisably one document.
 *
 * Colours are taken from `lib/receipt.ts`'s own palette rather than from `useColors`, for the
 * same reason: this follows the document, not the theme.
 *
 * ## Why the share buttons live in here
 *
 * `exportReceiptImage` captures a ref. Pointing it at the compact card meant "download" handed
 * over the summary — the other half of what was reported. Pointing it at THIS view means the
 * image is the full receipt, and it keeps the existing rule that the picture is the thing the
 * customer is looking at rather than a second rendering that can drift from it.
 */

/** The document palette, matching the exported PDF in `lib/receipt.ts`. */
const PAPER = {
  sheet: '#FFFFFF',
  ink: '#12161C',
  muted: '#697180',
  faint: '#98A0AD',
  hairline: '#E4E7EC',
  panel: '#F7F8FA',
  brand: '#D0472F',
} as const;

const TONE: Record<string, string> = {
  success: '#B44430',
  destructive: '#B3261E',
  pending: '#8A5300',
};

/**
 * The document itself, separated from the modal so `captureRef` has one thing to photograph
 * and so the layout can be reasoned about without the sheet around it.
 */
export const FullReceiptDocument = forwardRef<View, { data: ReceiptData }>(
  function FullReceiptDocument({ data }, ref) {
    const tint = TONE[data.statusTone ?? 'success'] ?? PAPER.muted;

    return (
      // `collapsable={false}` for the same reason ReceiptCard carries it: without it Android may
      // flatten the view out of the native hierarchy and view-shot photographs nothing.
      <View ref={ref} collapsable={false} style={styles.sheet}>
        {/*
          ── THE WATERMARK ────────────────────────────────────────────────────────────
          
          Requested: "for the receipt put outer logo as watermark". It is the conventional answer to
          the question a forwarded receipt has to survive — is this document genuine — and it is a
          better answer than the "Computer-generated receipt" disclaimer removed below, because it is
          part of the artwork rather than a sentence anyone could retype.
          
          THE MARK, not the wordmark. The brand symbol reads at this scale where fourteen characters of
          "PulsePay" set large would fight the amount for attention.
          
          Drawn FIRST so it sits under everything, and `pointerEvents="none"` so it cannot intercept a
          tap on the reference the customer is trying to select. Opacity is deliberately low: a
          watermark that competes with the figures has stopped being a watermark and started being a
          background. `captureRef` photographs this view, so it appears in the shared image and the PDF
          exactly as it does on screen.
        */}
        <View style={styles.watermark} pointerEvents="none">
          {/*
            The mark is drawn in the brand coral, NOT its default white. This receipt is a white
            sheet, so a white watermark (the default) was invisible at any opacity — which is why
            the logo never appeared on it. Coral at the sheet's low opacity is a legible watermark.
          */}
          <PulsePayMark size={230} color={PAPER.brand} />
        </View>

        {/* ── Letterhead ── */}
        <View style={styles.head}>
          <View style={styles.lockup}>
            {/* Coral, for the same reason as the watermark: the default white mark was invisible
                on white paper, so the letterhead showed the wordmark with no mark beside it. */}
            <PulsePayMark size={26} color={PAPER.brand} />
            <Text style={styles.wordmark}>
              Pulse<Text style={{ color: PAPER.brand }}>Pay</Text>
            </Text>
          </View>
          <Text style={styles.docType}>TRANSACTION RECEIPT</Text>
        </View>

        <View style={styles.rule} />

        {/* ── The figure, left-aligned at the top of the spine ── */}
        <Text style={styles.amountLabel}>
          {data.incoming ? 'AMOUNT RECEIVED' : 'AMOUNT SENT'}
        </Text>
        {/*
          ── No SIGN on the full receipt. Deliberate. ────────────────────────────
          This rendered `- ₦2,000.00` for anything outgoing. The card version
          (`ReceiptCard.tsx`) keeps its minus and should: that is the screen shown to the
          PAYER immediately after paying, where the sign says "this left your wallet" and
          matches the ledger they are about to see.

          This document is different. It is the one the customer SHARES — the proof they send
          to the person who was paid. From the beneficiary's side the money arrived, so a minus
          in front of it reads as a deduction, a reversal, or a debit against them. On a
          document whose entire purpose is confirming a payment landed, that is the one
          ambiguity worth removing.

          Nothing is lost, which is what makes this safe: `amountLabel` directly above already
          states the direction as words — AMOUNT SENT or AMOUNT RECEIVED. The sign was the
          second, weaker statement of a fact the label makes unambiguously, and the weaker one
          was the one open to being misread.
        */}
        <View style={styles.amountRow}>
          <Text style={styles.amount}>{data.amount}</Text>
        </View>
        <Text style={styles.what}>{data.title}</Text>

        <View style={[styles.statusPill, { borderColor: tint }]}>
          <Text style={[styles.statusText, { color: tint }]}>{data.statusLabel}</Text>
        </View>

        <View style={styles.rule} />

        {/* ── Every field, in full ── */}
        <Field label="Date & time" value={formatReceiptTimestamp(data.createdAt)} />
        {data.rows.map((row) => (
          <Field key={`${row.label}-${row.value}`} label={row.label} value={row.value} />
        ))}
        {data.accountName ? <Field label="From" value={data.accountName} /> : null}
        {data.accountNumber ? <Field label="Account" value={data.accountNumber} /> : null}

        {/*
          The FULL reference, not the shortened one.
          The card prints the first group because thirty-six characters of hex spoiled its
          composition and nobody quotes that down a phone line. Here there is room, and this is
          the copy somebody may be asked to match exactly — so it is complete, monospaced and
          selectable.

          GROUPED for reading, on instruction: it printed as one unbroken run of fourteen characters
          beside references elsewhere that arrive pre-grouped like `TXN-20260910-0164`. The separator is
          a narrow no-break space, so the reference is easier to read and to say aloud while the
          characters a customer selects and copies are unchanged — see `groupReferenceForDisplay` for
          why the stored value must stay unbroken.
        */}
        {data.reference ? (
          <View style={styles.refBlock}>
            <Text style={styles.refLabel}>REFERENCE</Text>
            <Text style={styles.refValue} selectable>
              {groupReferenceForDisplay(data.reference)}
            </Text>
          </View>
        ) : null}

        <View style={styles.rule} />

        {/*
          ── "Computer-generated receipt. No signature is required." IS REMOVED ──────
          
          On instruction, asked twice. I argued for keeping it the first time — that a customer
          presenting this to a landlord or an embassy needs a sentence explaining the absence of a wet
          signature — and the owner's judgement is the one that counts on what PulsePay's own receipt
          says. Recording the reasoning rather than the argument: no Nigerian bank's app receipt carries
          that line, it reads as a disclaimer on a document meant to inspire confidence, and the
          watermark below is the stronger answer to "is this genuine" anyway.
          
          The positioning line stays. See RECEIPT_TAGLINE.
        */}
        <Text style={styles.foot}>{RECEIPT_TAGLINE}</Text>
      </View>
    );
  },
);

function Field({ label, value }: { label: string; value: string }) {
  if (!String(value ?? '').trim()) return null;
  return (
    <View style={styles.field}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <Text style={styles.fieldValue}>{value}</Text>
    </View>
  );
}

/**
 * A document kept mounted off-screen, purely so it can be photographed.
 *
 * ## Why this exists
 *
 * "Image" disappeared from the download sheet on the transaction detail screen, and it was reported
 * immediately. The cause was the previous fix: that screen used to photograph its summary card, the
 * image therefore looked nothing like the PDF — no letterhead, no watermark, themed dark — so the
 * capture was removed and the image was left only inside the full-receipt modal. Correct about
 * WHICH view to photograph, wrong about the cost: the option vanished from where people look for it.
 *
 * `ShareReceipt` needs a ref to something rendered. The document only existed inside the modal, so
 * there was nothing to point at until the modal was open. This mounts one anyway.
 *
 * ## Why off-screen and not hidden
 *
 * `display: none` and `opacity: 0` are both wrong here for the same reason: view-shot photographs
 * what the platform DREW, and a view that was never drawn produces a blank image. Positioning it
 * absolutely at `left: -10000` keeps it fully laid out and rendered — just nowhere the customer can
 * see — which is the established way to do this.
 *
 * Mounted permanently rather than only while exporting, which removes the one genuinely fragile part
 * of the idea: there is no waiting for layout and no timing to get wrong, because the view has been
 * laid out and drawn since the screen appeared. The cost is rendering one extra receipt per screen,
 * which is a handful of text nodes.
 *
 * ## Why the width is explicit
 *
 * `styles.sheet` has no width of its own — inside the modal it takes the ScrollView's content width.
 * An absolutely positioned parent gives it nothing to fill, so it would collapse and the capture
 * would be a sliver. `width - 32` mirrors `modalContent`'s padding of 16, so the photographed sheet
 * is laid out exactly as wide as the one the customer sees when they open the receipt.
 *
 * Read from `useWindowDimensions` rather than a module-level `Dimensions.get`, so a rotation or a
 * foldable does not leave the captured width stale.
 */
export function useReceiptDocumentCapture(receipt: ReceiptData | null): {
  documentRef: React.RefObject<View | null>;
  documentNode: React.ReactNode;
} {
  const { width } = useWindowDimensions();
  // `useState` with an initialiser rather than `useRef`, matching `ViewFullReceipt` below: the
  // object identity has to be stable across renders for `ShareReceipt` to hold onto it.
  const documentRef = useState<React.RefObject<View | null>>(() => ({ current: null }))[0];

  return {
    documentRef,
    documentNode: receipt ? (
      <View
        style={[styles.offscreenDocument, { width: width - 32 }]}
        // Cannot intercept a touch, and invisible to assistive technology: it is a photographic
        // subject, not part of the screen.
        pointerEvents="none"
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        collapsable={false}
      >
        <FullReceiptDocument ref={documentRef} data={receipt} />
      </View>
    ) : null,
  };
}

/**
 * "View full receipt" — the button, and the sheet it opens.
 *
 * A modal rather than a route: it is a look at the receipt you have just been given, not a
 * place you navigate to, and coming back must not risk unwinding the success screen.
 */
export function ViewFullReceipt({ receipt }: { receipt: ReceiptData | null }) {
  const [open, setOpen] = useState(false);
  const insets = useSafeAreaInsets();
  const documentRef = useState<React.RefObject<View | null>>(() => ({ current: null }))[0];

  if (!receipt) return null;

  return (
    <>
      <Pressable
        onPress={() => setOpen(true)}
        accessibilityRole="button"
        accessibilityLabel="View full receipt"
        testID="button-view-full-receipt"
        style={({ pressed }) => [styles.cta, pressed && styles.ctaPressed]}
      >
        <Feather name="file-text" size={16} color={PAPER.brand} />
        <Text style={styles.ctaText}>View full receipt</Text>
      </Pressable>

      <Modal
        visible={open}
        animationType="slide"
        onRequestClose={() => setOpen(false)}
        // Presented over the app rather than replacing it, so dismissing returns to exactly
        // the success screen the customer left.
        presentationStyle="fullScreen"
      >
        <View style={styles.modal}>
          <View style={[styles.modalBar, { paddingTop: insets.top + 10 }]}>
            <Pressable
              onPress={() => setOpen(false)}
              accessibilityRole="button"
              accessibilityLabel="Close"
              testID="button-close-full-receipt"
              hitSlop={12}
            >
              <Feather name="x" size={22} color={PAPER.ink} />
            </Pressable>
            <Text style={styles.modalTitle}>Receipt</Text>
            <View style={{ width: 22 }} />
          </View>

          <ScrollView
            style={styles.flex}
            contentContainerStyle={[
              styles.modalContent,
              { paddingBottom: Math.max(insets.bottom, 12) + 16 },
            ]}
            showsVerticalScrollIndicator={false}
          >
            <FullReceiptDocument ref={documentRef} data={receipt} />

            {/*
              Sharing from HERE, where the full document is what is on screen — so the image
              that gets sent is the receipt the customer was just showing somebody, not the
              summary card from the screen behind.
            */}
            <ShareReceipt
              receipt={receipt}
              captureRef={documentRef}
              label="Download or share"
              containerStyle={styles.shareInSheet}
            />
          </ScrollView>
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },

  /* ── The button on the success screen ── */
  cta: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 12,
    paddingHorizontal: 18,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: PAPER.brand,
    marginTop: 12,
  },
  ctaPressed: { opacity: 0.7 },
  ctaText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14.5, color: PAPER.brand },

  /* ── The sheet ── */
  modal: { flex: 1, backgroundColor: PAPER.panel },
  modalBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingBottom: 12,
    backgroundColor: PAPER.sheet,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: PAPER.hairline,
  },
  modalTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 17, color: PAPER.ink },
  modalContent: { padding: 16, gap: 14 },
  shareInSheet: { marginTop: 2 },

  /*
   * The photographic subject — see `useReceiptDocumentCapture`.
   *
   * `left: -10000` rather than `display: none` or `opacity: 0`: view-shot photographs what was
   * drawn, so a view the platform skipped produces a blank image. This one is laid out and drawn
   * normally, just outside the screen. Height is left to the content; only the width has to be
   * stated, because the sheet has none of its own.
   */
  offscreenDocument: { position: 'absolute', left: -10000, top: 0 },

  /* ── The document ── */
  sheet: {
    backgroundColor: PAPER.sheet,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: PAPER.hairline,
    padding: 22,
    gap: 4,
    /*
     * `overflow: 'hidden'` so the watermark is clipped by the sheet's rounded corners instead of
     * bleeding past its edge. Without it a 230px mark on a narrow phone extends beyond the paper and
     * the receipt stops looking like a document.
     */
    overflow: 'hidden',
  },
  /*
   * The watermark sits behind the content, centred, rotated and very faint.
   *
   * `position: 'absolute'` with all four edges pinned rather than a fixed size, so it centres itself
   * on any sheet width. `opacity` is the whole design decision here — 0.08 is legible as a mark when
   * you look for it and invisible when reading the figures, which is what separates a watermark from a
   * background image. The rotation is what stops it reading as a mis-placed logo. 0.10 matches the
   * exported PDF's watermark so the on-screen and downloaded receipts read as one document.
   */
  watermark: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: 'center',
    justifyContent: 'center',
    opacity: 0.1,
    transform: [{ rotate: '-22deg' }],
  },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  lockup: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  wordmark: {
    fontFamily: 'Outfit_700Bold',
    fontSize: 19,
    color: PAPER.ink,
    letterSpacing: -0.4,
  },
  docType: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 8.5,
    letterSpacing: 1.1,
    color: PAPER.faint,
  },
  rule: { height: StyleSheet.hairlineWidth, backgroundColor: PAPER.hairline, marginVertical: 14 },

  amountLabel: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 9,
    letterSpacing: 1.1,
    color: PAPER.muted,
  },
  /* The sign is its own element for the reason documented on ReceiptCard: a hyphen set
     immediately before ₦ merges with the naira's crossbars and reads as a strikethrough. */
  amountRow: { flexDirection: 'row', alignItems: 'baseline', marginTop: 4 },
  /*
   * `amountSign` is gone with the sign it styled — see the note at the amount. Deleted rather
   * than left behind: an orphaned style is the next person's evidence that a thing still exists.
   */
  amount: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 31,
    color: PAPER.ink,
    letterSpacing: -0.6,
  },
  what: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13.5, color: PAPER.muted, marginTop: 2 },
  statusPill: {
    alignSelf: 'flex-start',
    marginTop: 10,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: 1,
  },
  statusText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 10.5, letterSpacing: 0.4 },

  field: { flexDirection: 'row', justifyContent: 'space-between', gap: 16, paddingVertical: 6 },
  fieldLabel: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5, color: PAPER.muted },
  fieldValue: {
    fontFamily: 'PlusJakartaSans_600SemiBold',
    fontSize: 12.5,
    color: PAPER.ink,
    flexShrink: 1,
    textAlign: 'right',
  },

  refBlock: { backgroundColor: PAPER.panel, borderRadius: 10, padding: 12, marginTop: 10, gap: 3 },
  refLabel: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 8.5,
    letterSpacing: 1,
    color: PAPER.faint,
  },
  refValue: { fontFamily: 'monospace', fontSize: 11.5, color: PAPER.ink, letterSpacing: 0.2 },

  /*
   * `footNote` is GONE, not commented out. It styled the "Computer-generated receipt. No signature
   * is required." line, which was removed above — a StyleSheet entry no element references is dead
   * weight that reads as though the note is coming back.
   */
  foot: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 10, lineHeight: 16, color: PAPER.faint },
});
