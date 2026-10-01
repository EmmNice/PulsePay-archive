import { useState, type RefObject } from 'react';
import {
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
import { appAlert } from '@/lib/appDialog';

export function ShareReceipt({
  receipt,
  captureRef,
  label = 'Share receipt',
  variant = 'button',
  containerStyle,
}: {
  receipt: ReceiptData | null;
  captureRef?: RefObject<View | null>;
  label?: string;
  variant?: 'button' | 'link';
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
      if (!result.ok && result.reason !== 'CANCELLED') {
        appAlert('Could not share the receipt', result.message);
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
          {}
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
