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
import { CounterpartyLogo } from '@/components/CounterpartyLogo';
import { ShareReceipt } from '@/components/ShareReceipt';
import {
  formatReceiptTimestamp,
  groupReferenceForDisplay,
  RECEIPT_PLATFORM_LINE,
  RECEIPT_PLATFORM_NOTE,
  type ReceiptData,
} from '@/lib/receipt';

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

export const FullReceiptDocument = forwardRef<View, { data: ReceiptData }>(
  function FullReceiptDocument({ data }, ref) {
    const tint = TONE[data.statusTone ?? 'success'] ?? PAPER.muted;

    return (
      <View ref={ref} collapsable={false} style={styles.sheet}>
        {}
        <View style={styles.watermark} pointerEvents="none">
          {}
          <PulsePayMark size={230} color={PAPER.brand} />
        </View>

        {}
        <View style={styles.head}>
          <View style={styles.lockup}>
            {}
            <PulsePayMark size={26} color={PAPER.brand} />
            <Text style={styles.wordmark}>
              Pulse<Text style={{ color: PAPER.brand }}>Pay</Text>
            </Text>
          </View>
          <Text style={styles.docType}>TRANSACTION RECEIPT</Text>
        </View>

        <View style={styles.rule} />

        {}
        <Text style={styles.amountLabel}>
          {data.incoming ? 'AMOUNT RECEIVED' : 'AMOUNT SENT'}
        </Text>
        {}
        <View style={styles.amountRow}>
          <Text style={styles.amount}>{data.amount}</Text>
        </View>
        <View style={styles.whatRow}>
          {data.mark ? <CounterpartyLogo spec={data.mark} size={26} /> : null}
          <Text style={styles.what}>{data.title}</Text>
        </View>

        <View style={[styles.statusPill, { borderColor: tint }]}>
          <Text style={[styles.statusText, { color: tint }]}>{data.statusLabel}</Text>
        </View>

        <View style={styles.rule} />

        {}
        <Field label="Date & time" value={formatReceiptTimestamp(data.createdAt)} />
        {data.rows.map((row) => (
          <Field key={`${row.label}-${row.value}`} label={row.label} value={row.value} />
        ))}
        {data.accountName ? <Field label="From" value={data.accountName} /> : null}
        {data.accountNumber ? <Field label="Account" value={data.accountNumber} /> : null}

        {}
        {data.reference ? (
          <Field label="Reference" value={groupReferenceForDisplay(data.reference)} selectable />
        ) : null}

        <View style={styles.rule} />

        {}
        {}
        <View style={styles.platform}>
          <Text style={styles.platformName}>{RECEIPT_PLATFORM_LINE}</Text>
          <Text style={styles.platformNote}>{RECEIPT_PLATFORM_NOTE}</Text>
        </View>
      </View>
    );
  },
);

function Field({
  label,
  value,
  selectable = false,
}: {
  label: string;
  value: string;
  selectable?: boolean;
}) {
  if (!String(value ?? '').trim()) return null;
  return (
    <View style={styles.field}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <Text style={styles.fieldValue} selectable={selectable}>
        {value}
      </Text>
    </View>
  );
}

export function useReceiptDocumentCapture(receipt: ReceiptData | null): {
  documentRef: React.RefObject<View | null>;
  documentNode: React.ReactNode;
} {
  const { width } = useWindowDimensions();
  const documentRef = useState<React.RefObject<View | null>>(() => ({ current: null }))[0];

  return {
    documentRef,
    documentNode: receipt ? (
      <View
        style={[styles.offscreenDocument, { width: width - 32 }]}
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

            {}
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
  modalTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 17, color: PAPER.ink },
  modalContent: { padding: 16, gap: 14 },
  shareInSheet: { marginTop: 2 },

  offscreenDocument: { position: 'absolute', left: -10000, top: 0 },

  sheet: {
    backgroundColor: PAPER.sheet,
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: PAPER.hairline,
    padding: 22,
    gap: 4,
    overflow: 'hidden',
  },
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
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 19,
    color: PAPER.ink,
    letterSpacing: 0,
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
  amountRow: { flexDirection: 'row', alignItems: 'baseline', marginTop: 4 },
  amount: {
    fontFamily: 'PlusJakartaSans_700Bold',
    fontSize: 31,
    color: PAPER.ink,
    letterSpacing: 0,
  },
  whatRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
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

  foot: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 10, lineHeight: 16, color: PAPER.faint },

  platform: {
    marginTop: 14,
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: PAPER.hairline,
    gap: 4,
  },
  platformName: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12, color: PAPER.ink },
  platformNote: {
    fontFamily: 'PlusJakartaSans_400Regular',
    fontSize: 11,
    lineHeight: 15.4,
    color: PAPER.muted,
  },
});
