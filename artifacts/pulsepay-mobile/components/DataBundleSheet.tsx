import React, { useMemo, useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { Feather } from '@expo/vector-icons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useColors } from '@/hooks/useColors';

export interface SheetPlan {
  planId: string;
  size: string;
  headline: string;
  detail: string | null;
  validity: string;
  price: number;
  payable?: number;
  discount?: number;
  discountPercent?: number | null;
  /** Cashback this plan earns once delivered; the full price is paid. */
  cashback?: number;
  cashbackPercent?: number | null;
  bucket: string;
}

export interface SheetBucket {
  id: string;
  label: string;
  count: number;
}

export function planPricing(p: SheetPlan): { payable: number; saved: number; badge: string | null } {
  const payable = p.payable ?? p.price;
  const saved = p.discount ?? Math.max(0, p.price - payable);
  const cashback = p.cashback ?? 0;
  const badge =
    saved > 0
      ? p.discountPercent
        ? `Save ${p.discountPercent}%`
        : `Save ₦${saved.toLocaleString()}`
      : cashback > 0
        ? p.cashbackPercent
          ? `${p.cashbackPercent}% cashback`
          : `₦${cashback.toLocaleString()} cashback`
        : null;
  return { payable, saved, badge };
}

export function describePlan(p: SheetPlan | undefined): string | null {
  if (!p) return null;
  return `${p.headline} · ${p.validity}`;
}

export function DataBundleSheet({
  visible,
  onClose,
  plans,
  buckets,
  selectedPlanId,
  onSelect,
}: {
  visible: boolean;
  onClose: () => void;
  plans: SheetPlan[];
  buckets: SheetBucket[];
  selectedPlanId: string;
  onSelect: (planId: string) => void;
}) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const [filter, setFilter] = useState<string | null>(null);

  const visiblePlans = useMemo(
    () => (filter ? plans.filter((p) => p.bucket === filter) : plans),
    [plans, filter],
  );

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.root}>
        {}
        <Pressable
          style={styles.scrim}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="Close bundle list"
        />
        <View
          style={[
            styles.sheet,
            {
              backgroundColor: colors.background,
              borderColor: colors.border,
              paddingBottom: Math.max(insets.bottom, 12) + 8,
            },
          ]}
        >
          <View style={[styles.grip, { backgroundColor: colors.border }]} />

          <View style={styles.head}>
            <Text style={[styles.title, { color: colors.foreground }]}>Select data bundle</Text>
            <TouchableOpacity
              onPress={onClose}
              hitSlop={12}
              accessibilityRole="button"
              accessibilityLabel="Close"
              testID="data-bundle-sheet-close"
            >
              <Feather name="x" size={20} color={colors.mutedForeground} />
            </TouchableOpacity>
          </View>

          {}
          {buckets.length > 0 && (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.filterRow}
            >
              {[{ id: null as string | null, label: 'All', count: plans.length }, ...buckets].map((b) => {
                const active = filter === b.id;
                return (
                  <TouchableOpacity
                    key={b.id ?? 'all'}
                    onPress={() => setFilter(b.id)}
                    activeOpacity={0.8}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                    style={[
                      styles.filterChip,
                      {
                        borderColor: active ? colors.primary : colors.border,
                        backgroundColor: active ? colors.primary : colors.card,
                      },
                    ]}
                    testID={`data-bundle-filter-${b.id ?? 'all'}`}
                  >
                    <Text
                      style={[
                        styles.filterChipText,
                        { color: active ? colors.primaryForeground : colors.foreground },
                      ]}
                    >
                      {b.label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
          )}

          <ScrollView
            style={styles.list}
            contentContainerStyle={styles.listContent}
            showsVerticalScrollIndicator={false}
          >
            {visiblePlans.map((p) => {
              const selected = p.planId === selectedPlanId;
              const { payable, saved, badge } = planPricing(p);
              return (
                <TouchableOpacity
                  key={p.planId}
                  onPress={() => {
                    void Haptics.selectionAsync();
                    onSelect(p.planId);
                    onClose();
                  }}
                  activeOpacity={0.85}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  testID={`data-plan-${p.planId}`}
                  style={[
                    styles.row,
                    {
                      backgroundColor: selected ? `${colors.primary}1A` : colors.card,
                      borderColor: selected ? colors.primary : 'transparent',
                    },
                  ]}
                >
                  <View style={styles.rowMain}>
                    <Text style={[styles.rowTitle, { color: colors.foreground }]} numberOfLines={1}>
                      {p.headline}
                      <Text style={[styles.rowValidity, { color: colors.mutedForeground }]}>
                        {`  ·  ${p.validity}`}
                      </Text>
                    </Text>
                    {p.detail ? (
                      <Text style={[styles.rowDetail, { color: colors.mutedForeground }]} numberOfLines={1}>
                        {p.detail}
                      </Text>
                    ) : null}
                  </View>

                  <View style={styles.rowPrice}>
                    {saved > 0 ? (
                      <Text style={[styles.rowFace, { color: colors.mutedForeground }]} numberOfLines={1}>
                        ₦{p.price.toLocaleString()}
                      </Text>
                    ) : null}
                    <Text style={[styles.rowAmount, { color: colors.foreground }]} numberOfLines={1}>
                      ₦{payable.toLocaleString()}
                    </Text>
                    {badge ? (
                      <View style={[styles.rowBadge, { backgroundColor: colors.credit }]}>
                        <Text style={[styles.rowBadgeText, { color: colors.creditForeground }]}>
                          {badge}
                        </Text>
                      </View>
                    ) : null}
                  </View>

                  {selected ? (
                    <Feather name="check-circle" size={18} color={colors.primary} />
                  ) : null}
                </TouchableOpacity>
              );
            })}

            {visiblePlans.length === 0 ? (
              <Text style={[styles.empty, { color: colors.mutedForeground }]}>
                No bundles in this group.
              </Text>
            ) : null}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, justifyContent: 'flex-end' },
  scrim: { ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(0,0,0,0.55)' },
  sheet: {
    borderTopLeftRadius: 26,
    borderTopRightRadius: 26,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 18,
    paddingTop: 8,
    maxHeight: '82%',
  },
  grip: { alignSelf: 'center', width: 40, height: 4, borderRadius: 2, marginBottom: 12 },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 },
  title: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 19 },
  filterRow: { flexDirection: 'row', gap: 8, paddingBottom: 14, paddingRight: 4 },
  filterChip: {
    paddingHorizontal: 16,
    height: 36,
    justifyContent: 'center',
    borderWidth: 1.5,
    borderRadius: 999,
  },
  filterChipText: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 13 },
  list: { flexGrow: 0 },
  listContent: { gap: 8, paddingBottom: 4 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 13,
    borderRadius: 14,
    borderWidth: 1.5,
  },
  rowMain: { flex: 1, minWidth: 0, gap: 2 },
  rowTitle: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  rowValidity: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5 },
  rowDetail: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5 },
  rowPrice: { alignItems: 'flex-end', gap: 1 },
  rowAmount: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 15 },
  rowFace: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 10.5, textDecorationLine: 'line-through' },
  rowBadge: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999, marginTop: 2 },
  rowBadgeText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 10 },
  empty: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, textAlign: 'center', paddingVertical: 24 },
});
