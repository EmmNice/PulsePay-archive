import { useState, type RefObject } from 'react';
import {
  Alert,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { Feather } from '@expo/vector-icons';

import { useColors } from '@/hooks/useColors';
import { OptionSheet } from '@/components/OptionSheet';
import { exportReceiptImage, exportReceiptPdf } from '@/lib/receiptExport';
import type { ReceiptData } from '@/lib/receipt';

/**
 * "Share receipt", with the same two formats everywhere it appears.
 *
 * ## Why this is a component rather than a copied handler
 *
 * The export layer has been correct for a while and reached exactly one screen. Putting a share
 * button on the four success screens meant copying this handler four times — the format sheet, the
 * in-flight guard, the cancelled-versus-failed distinction, the haptic — and a copied handler is
 * one where the fifth screen quietly offers only a PDF, or reports a cancellation as a failure.
 *
 * ## Two formats, because they are wanted for different things
 *
 * The PDF is the document: attached to an email, filed against an expense claim, sent to a
 * landlord. The image is what actually gets sent on WhatsApp. Offering one would be choosing for
 * the customer, and the labels say what each is FOR rather than naming a file extension — nobody
 * opens this sheet wanting to think about MIME types.
 *
 * `captureRef` is what the image is taken of, so the picture is the receipt the customer is
 * looking at rather than a second rendering that can drift from it. A caller with nothing on
 * screen to photograph passes none, and the sheet then offers the document alone — an honest
 * reduction, and better than capturing something the customer never saw.
 */
export function ShareReceipt({
  receipt,
  captureRef,
  label = 'Share receipt',
  variant = 'button',
  containerStyle,
}: {
  /** Built by `buildTransactionReceipt`, so every surface shares one document. */
  receipt: ReceiptData | null;
  captureRef?: RefObject<View | null>;
  label?: string;
  /** `link` for the inline text style the success screens use under a primary action. */
  variant?: 'button' | 'link';
  /**
   * Layout from the caller, never guessed here.
   *
   * The detail screen sits this in a two-up action row and needs `flex: 1`; the success screens
   * centre it under a card. Baking either in would break the other, and a `flex: 1` default would
   * stretch it vertically wherever the parent is a column.
   */
  containerStyle?: StyleProp<ViewStyle>;
}) {
  const colors = useColors();
  const [sheetOpen, setSheetOpen] = useState(false);
  const [exporting, setExporting] = useState<null | 'pdf' | 'png'>(null);

  const runExport = async (kind: 'pdf' | 'png') => {
    if (!receipt || exporting) return;
    setExporting(kind);
    try {
      const result =
        kind === 'pdf'
          ? await exportReceiptPdf(receipt)
          : captureRef
            ? await exportReceiptImage(captureRef, receipt)
            : await exportReceiptPdf(receipt);
      /*
       * A cancellation is not a failure. The customer closed the share sheet; telling them
       * something went wrong would be inventing a problem they just avoided.
       */
      if (!result.ok && result.reason !== 'CANCELLED') {
        // Surfaced rather than swallowed: silence after tapping Share is indistinguishable from
        // the button being broken.
        Alert.alert('Could not share the receipt', result.message);
      } else if (result.ok) {
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      }
    } finally {
      setExporting(null);
    }
  };

  if (!receipt) return null;

  const busy = exporting !== null;

  return (
    <>
      <TouchableOpacity
        onPress={() => setSheetOpen(true)}
        disabled={busy}
        accessibilityRole="button"
        accessibilityLabel={label}
        testID="button-share-receipt"
        activeOpacity={0.75}
        style={[
          variant === 'button'
            ? [styles.button, { borderColor: colors.border, backgroundColor: colors.card }]
            : styles.link,
          containerStyle,
        ]}
      >
        <Feather
          name="share-2"
          size={variant === 'button' ? 17 : 15}
          color={variant === 'button' ? colors.foreground : colors.primary}
        />
        <Text
          style={[
            variant === 'button' ? styles.buttonText : styles.linkText,
            { color: variant === 'button' ? colors.foreground : colors.primary },
          ]}
        >
          {/*
            The in-flight label names the format being prepared. A PDF render and a view capture
            take visibly different amounts of time, and "Preparing…" for both leaves the customer
            unsure which of the two they picked.
          */}
          {exporting === 'pdf'
            ? 'Preparing PDF…'
            : exporting === 'png'
              ? 'Preparing image…'
              : label}
        </Text>
      </TouchableOpacity>

      <OptionSheet
        visible={sheetOpen}
        onDismiss={() => setSheetOpen(false)}
        title="Share receipt"
        testID="sheet-receipt-format"
        options={[
          {
            key: 'pdf',
            label: 'PDF document',
            description: 'Best for a dispute, an expense claim or email',
            icon: 'file-text',
            onPress: () => void runExport('pdf'),
          },
          ...(captureRef
            ? [
                {
                  key: 'png',
                  label: 'Image',
                  description: 'Best for WhatsApp or saving to your photos',
                  icon: 'image' as const,
                  onPress: () => void runExport('png'),
                },
              ]
            : []),
        ]}
      />
    </>
  );
}

const styles = StyleSheet.create({
  button: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    height: 50,
    borderRadius: 14,
    borderWidth: 1,
  },
  buttonText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14.5 },
  link: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, paddingVertical: 10 },
  linkText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 14 },
});
