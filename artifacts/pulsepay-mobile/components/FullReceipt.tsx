import { forwardRef, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';

import { PulsePayMark } from '@/components/PulsePayMark';
import { ShareReceipt } from '@/components/ShareReceipt';
import { formatReceiptTimestamp, RECEIPT_TAGLINE, type ReceiptData } from '@/lib/receipt';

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
        {/* ── Letterhead ── */}
        <View style={styles.head}>
          <View style={styles.lockup}>
            <PulsePayMark size={26} />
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
        <View style={styles.amountRow}>
          {data.incoming ? null : <Text style={styles.amountSign}>-</Text>}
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
        */}
        {data.reference ? (
          <View style={styles.refBlock}>
            <Text style={styles.refLabel}>REFERENCE</Text>
            <Text style={styles.refValue} selectable>
              {data.reference}
            </Text>
          </View>
        ) : null}

        <View style={styles.rule} />

        {/*
          The functional line stays, and the brand line is what changed.
          
          "Computer-generated receipt. No signature is required." is not decoration — a customer
          presenting this to a landlord, an embassy or a supplier is being asked to prove a payment,
          and that sentence is what stops the absence of a wet signature being treated as a defect.
          Dropping it would make the receipt prettier and less useful, so it is kept, compact, above
          the positioning line. See RECEIPT_TAGLINE for the claim it now carries.
        */}
        <Text style={styles.footNote}>Computer-generated receipt. No signature is required.</Text>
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

  /* ── The document ── */
  sheet: {
    backgroundColor: PAPER.sheet,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: PAPER.hairline,
    padding: 22,
    gap: 4,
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
  amountSign: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 31,
    color: PAPER.ink,
    marginRight: 7,
  },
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

  /* The functional no-signature note: smaller and quieter than the positioning line. */
  footNote: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 9.5, lineHeight: 15, color: PAPER.faint, marginBottom: 6 },
  foot: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 10, lineHeight: 16, color: PAPER.faint },
});
