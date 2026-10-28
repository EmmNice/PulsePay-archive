import { forwardRef } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import Svg, { Polygon } from 'react-native-svg';

import { PulsePayMark } from '@/components/PulsePayMark';
import { CounterpartyLogo } from '@/components/CounterpartyLogo';
import { useColors } from '@/hooks/useColors';
import { formatReceiptTimestamp, shortReference, type ReceiptData } from '@/lib/receipt';

export const ReceiptCard = forwardRef<View, { data: ReceiptData }>(function ReceiptCard(
  { data },
  ref,
) {
  const colors = useColors();

  const { ground, ink } =
    data.statusTone === 'success'
      ?
        { ground: colors.accent, ink: colors.accentForeground }
      : data.statusTone === 'destructive'
        ? { ground: `${colors.destructive}18`, ink: colors.destructive }
        : data.statusTone === 'pending'
          ? { ground: `${colors.warning}18`, ink: colors.warning }
          : { ground: colors.muted, ink: colors.mutedForeground };

  const reference = shortReference(data.reference);

  /*
   * Laid out like a paper receipt (the Stripe receipt the customer pointed at): a coral diagonal
   * band with the PulsePay mark on a round badge, "Receipt from PulsePay" and its number, the
   * amount, then a Summary box and the details. The faint mark behind it all is the watermark.
   */
  return (
    <View ref={ref} collapsable={false} style={styles.capture}>
      <View style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
        <View style={styles.watermark} pointerEvents="none">
          <PulsePayMark size={170} color={colors.foreground} />
        </View>

        <View style={styles.band} pointerEvents="none">
          <Svg width="100%" height="100%" viewBox="0 0 100 40" preserveAspectRatio="none">
            <Polygon points="0,0 100,0 100,16 0,34" fill={colors.primary} />
            <Polygon points="62,0 100,0 100,16 62,22.9" fill="#FFFFFF" fillOpacity={0.12} />
          </Svg>
        </View>
        <View style={[styles.badge, { backgroundColor: '#FFFFFF', borderColor: `${colors.primary}40` }]}>
          <PulsePayMark size={30} color={colors.primary} />
        </View>

        <Text style={[styles.heading, { color: colors.foreground }]}>Receipt from PulsePay</Text>
        {reference ? (
          <Text style={[styles.number, { color: colors.mutedForeground }]}>Receipt #{reference}</Text>
        ) : null}

        <View style={styles.amountRow}>
          {data.incoming ? null : (
            <Text style={[styles.amountSign, { color: colors.foreground }]}>-</Text>
          )}
          <Text style={[styles.amount, { color: colors.foreground }]}>{data.amount}</Text>
        </View>

        <View style={[styles.status, { backgroundColor: ground, borderColor: `${ink}33` }]}>
          <Text style={[styles.statusText, { color: ink }]}>{data.statusLabel}</Text>
        </View>

        <Text style={[styles.sectionLabel, { color: colors.mutedForeground }]}>SUMMARY</Text>
        <View style={[styles.summary, { backgroundColor: colors.muted, borderColor: colors.border }]}>
          <View style={styles.summaryRow}>
            <View style={styles.summaryWho}>
              {data.mark ? <CounterpartyLogo spec={data.mark} size={28} /> : null}
              <Text style={[styles.summaryText, { color: colors.foreground }]} numberOfLines={2}>{data.title}</Text>
            </View>
            <Text style={[styles.summaryText, { color: colors.foreground }]}>{data.amount}</Text>
          </View>
          <View style={[styles.rule, { backgroundColor: colors.border }]} />
          <View style={styles.summaryRow}>
            <Text style={[styles.summaryTotal, { color: colors.foreground }]}>{data.incoming ? 'Amount received' : 'Amount paid'}</Text>
            <Text style={[styles.summaryTotal, { color: colors.foreground }]}>{data.amount}</Text>
          </View>
        </View>

        <Row label="Date" value={formatReceiptTimestamp(data.createdAt)} colors={colors} />

        {data.rows.map((row) => (
          <Row key={`${row.label}-${row.value}`} label={row.label} value={row.value} colors={colors} />
        ))}

        {data.accountName ? (
          <Row label="From" value={data.accountName} colors={colors} />
        ) : null}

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
  capture: { width: '100%' },
  card: {
    borderRadius: 16,
    borderWidth: 1,
    paddingHorizontal: 18,
    paddingTop: 16,
    paddingBottom: 18,
    alignItems: 'center',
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
    opacity: 0.08,
    transform: [{ rotate: '-22deg' }],
  },
  band: { position: 'absolute', top: 0, left: 0, right: 0, height: 96 },
  badge: {
    width: 64,
    height: 64,
    borderRadius: 32,
    borderWidth: 3,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 34,
    marginBottom: 10,
  },
  heading: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 17, textAlign: 'center' },
  number: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13, marginBottom: 10 },
  sectionLabel: { alignSelf: 'flex-start', fontFamily: 'PlusJakartaSans_700Bold', fontSize: 11, letterSpacing: 0.6, marginTop: 16, marginBottom: 6 },
  summary: { width: '100%', borderRadius: 8, borderWidth: StyleSheet.hairlineWidth, paddingHorizontal: 14, paddingVertical: 10, marginBottom: 10 },
  summaryRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 12, paddingVertical: 4 },
  summaryWho: { flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 1 },
  summaryText: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 13.5, flexShrink: 1 },
  summaryTotal: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 14 },
  amountRow: { flexDirection: 'row', alignItems: 'baseline' },
  amountSign: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 30, marginRight: 7 },
  amount: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 30, letterSpacing: 0 },
  status: {
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    marginTop: 4,
    borderWidth: StyleSheet.hairlineWidth,
  },
  statusText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 11.5, letterSpacing: 0.3 },
  rule: { height: StyleSheet.hairlineWidth, width: '100%', marginVertical: 6 },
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
  rowValueMono: { fontFamily: 'monospace', letterSpacing: 0.6 },
});
