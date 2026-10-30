import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Svg, { Circle, G, Line, Rect, Text as SvgText } from 'react-native-svg';

import { useColors } from '@/hooks/useColors';
import { bucketLabel, compactNaira, niceMax, type SeriesPoint } from '@/lib/moneyManager';

const FONT = 'PlusJakartaSans_500Medium';

/**
 * Money in and money out per day or month, as paired bars. Tapping a bar selects that day or month,
 * and the screen lists its transactions.
 */
export function FlowBarChart({
  points,
  selected,
  onSelect,
  height = 190,
}: {
  points: readonly SeriesPoint[];
  selected: string | null;
  onSelect: (key: string | null) => void;
  height?: number;
}) {
  const colors = useColors();
  const [width, setWidth] = useState(0);
  const axis = 44;
  const bottom = 22;
  const top = 8;
  const plotW = Math.max(0, width - axis);
  const plotH = height - bottom - top;
  const max = niceMax(Math.max(0, ...points.map((p) => Math.max(p.moneyIn, p.moneyOut))));
  const slot = points.length ? plotW / points.length : 0;
  const bar = Math.max(2, Math.min(14, slot * 0.34));
  const labelEvery = Math.max(1, Math.ceil(points.length / 6));
  const y = (v: number) => top + plotH - (v / max) * plotH;

  return (
    <View onLayout={(e) => setWidth(e.nativeEvent.layout.width)} testID="mm-flow-chart">
      {width > 0 ? (
        <Svg width={width} height={height}>
          {[0, 0.5, 1].map((f) => (
            <G key={f}>
              <Line x1={axis} x2={width} y1={y(max * f)} y2={y(max * f)} stroke={colors.border} strokeWidth={1} />
              <SvgText x={axis - 6} y={y(max * f) + 4} fontSize={10} fontFamily={FONT} fill={colors.mutedForeground} textAnchor="end">
                {compactNaira(max * f)}
              </SvgText>
            </G>
          ))}
          {points.map((p, i) => {
            const x = axis + i * slot + slot / 2;
            const active = selected === p.key;
            const dim = selected !== null && !active;
            return (
              <G key={p.key} opacity={dim ? 0.35 : 1}>
                {active ? <Rect x={axis + i * slot} y={top} width={slot} height={plotH} fill={colors.secondary} /> : null}
                <Rect x={x - bar - 1} y={y(p.moneyIn)} width={bar} height={Math.max(0, top + plotH - y(p.moneyIn))} rx={2} fill={colors.credit} />
                <Rect x={x + 1} y={y(p.moneyOut)} width={bar} height={Math.max(0, top + plotH - y(p.moneyOut))} rx={2} fill={colors.primaryFill} />
                {i % labelEvery === 0 ? (
                  <SvgText x={x} y={height - 6} fontSize={10} fontFamily={FONT} fill={colors.mutedForeground} textAnchor="middle">
                    {bucketLabel(p.key)}
                  </SvgText>
                ) : null}
                <Rect
                  x={axis + i * slot}
                  y={0}
                  width={slot}
                  height={height}
                  fill="transparent"
                  onPress={() => onSelect(active ? null : p.key)}
                />
              </G>
            );
          })}
        </Svg>
      ) : (
        <View style={{ height }} />
      )}
      <View style={styles.legend}>
        <LegendDot color={colors.credit} label="Money in" />
        <LegendDot color={colors.primaryFill} label="Money out" />
      </View>
    </View>
  );
}

function LegendDot({ color, label }: { color: string; label: string }) {
  const colors = useColors();
  return (
    <View style={styles.legendItem}>
      <View style={[styles.dot, { backgroundColor: color }]} />
      <Text style={[styles.legendText, { color: colors.mutedForeground }]}>{label}</Text>
    </View>
  );
}

/** Colours for category segments, from the theme and then fixed accents. */
export function segmentColors(colors: ReturnType<typeof useColors>): string[] {
  return [colors.primaryFill, '#3B82F6', colors.warning, '#8B5CF6', '#0EA5A4', '#E11D48', '#64748B', colors.mutedForeground];
}

/**
 * Spending by category as a ring. The legend rows are the tap targets: tapping one selects the
 * category, and the screen lists its transactions.
 */
export function CategoryDonut({
  categories,
  selected,
  onSelect,
  size = 168,
}: {
  categories: ReadonlyArray<{ key: string; label: string; total: number; share: number }>;
  selected: string | null;
  onSelect: (key: string | null) => void;
  size?: number;
}) {
  const colors = useColors();
  const palette = segmentColors(colors);
  const stroke = 22;
  const r = (size - stroke) / 2;
  const circumference = 2 * Math.PI * r;
  const total = categories.reduce((s, c) => s + c.total, 0);
  let offset = 0;

  return (
    <View style={styles.donutWrap} testID="mm-category-donut">
      <Svg width={size} height={size}>
        <G rotation={-90} origin={`${size / 2}, ${size / 2}`}>
          <Circle cx={size / 2} cy={size / 2} r={r} stroke={colors.secondary} strokeWidth={stroke} fill="none" />
          {total > 0
            ? categories.map((c, i) => {
                const length = (c.total / total) * circumference;
                const segment = (
                  <Circle
                    key={c.key}
                    cx={size / 2}
                    cy={size / 2}
                    r={r}
                    stroke={palette[i % palette.length]}
                    strokeWidth={selected === c.key ? stroke + 4 : stroke}
                    strokeDasharray={`${Math.max(0, length - 2)} ${circumference}`}
                    strokeDashoffset={-offset}
                    fill="none"
                    opacity={selected && selected !== c.key ? 0.35 : 1}
                    onPress={() => onSelect(selected === c.key ? null : c.key)}
                  />
                );
                offset += length;
                return segment;
              })
            : null}
        </G>
      </Svg>
      <View style={styles.legendList}>
        {categories.map((c, i) => (
          <Pressable
            key={c.key}
            onPress={() => onSelect(selected === c.key ? null : c.key)}
            style={[styles.legendRow, selected === c.key && { backgroundColor: colors.secondary }]}
            accessibilityRole="button"
            accessibilityLabel={`${c.label}, ${Math.round(c.share)} percent. Show transactions`}
            testID={`mm-category-${c.key}`}
          >
            <View style={[styles.dot, { backgroundColor: palette[i % palette.length] }]} />
            <Text style={[styles.legendLabel, { color: colors.foreground }]} numberOfLines={1}>{c.label}</Text>
            <Text style={[styles.legendShare, { color: colors.mutedForeground }]}>{Math.round(c.share)}%</Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

/** A slim track showing how much of a limit or target is used. */
export function ProgressTrack({ share, tone }: { share: number; tone: string }) {
  const colors = useColors();
  return (
    <View style={[styles.track, { backgroundColor: colors.muted }]}>
      <View style={[styles.fill, { width: `${Math.round(Math.max(0, Math.min(1, share)) * 100)}%`, backgroundColor: tone }]} />
    </View>
  );
}

const styles = StyleSheet.create({
  legend: { flexDirection: 'row', gap: 16, marginTop: 6, paddingLeft: 44 },
  legendItem: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  dot: { width: 9, height: 9, borderRadius: 5 },
  legendText: { fontFamily: FONT, fontSize: 12 },
  donutWrap: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  legendList: { flex: 1, gap: 2 },
  legendRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 6, paddingHorizontal: 6, borderRadius: 8 },
  legendLabel: { flex: 1, fontFamily: FONT, fontSize: 13 },
  legendShare: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 12 },
  track: { height: 8, borderRadius: 4, overflow: 'hidden' },
  fill: { height: 8, borderRadius: 4 },
});
