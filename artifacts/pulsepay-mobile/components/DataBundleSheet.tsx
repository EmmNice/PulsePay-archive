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

/**
 * Pick a data bundle from a sheet, instead of scrolling a wall of tiles.
 *
 * ## Why this replaced the grid
 *
 * The Buy Data screen rendered every bundle for the chosen duration as a two-column grid of
 * tiles. On MTN's monthly bucket that is ~30 tiles, so the screen ran for several screenfuls
 * and the button that actually pays was pushed below the fold — the owner's report was
 * literally "look at data, nowhere to pay". Two things were wrong at once: the list was
 * unbounded, and the commit control's visibility depended on how long the list happened to be.
 *
 * A dropdown that opens a sheet fixes both, and it is the pattern the owner asked for by
 * pointing at another Nigerian bank's app: the screen stays one short form (number →
 * bundle → pay) whose height does not depend on the catalogue, and the pay button is always
 * on screen because nothing can push it down.
 *
 * ## Why the duration filter moved in here
 *
 * The duration chips used to sit on the screen, above the grid, so choosing "Monthly" was a
 * step you took on the form before you could see any prices. Inside the sheet they are what
 * they actually are — a filter over one list — and "All" becomes possible, which it was not
 * before: the old screen could only ever show one bucket at a time.
 *
 * ## Prices shown here are the SERVER's
 *
 * `payable` is what the wallet will be debited (the admin's `data_commission_percent` and any
 * flat per-plan rule already applied by `GET /api/data/plans`), `price` is the face value it
 * is struck through against. This component never computes a discount — doing that on the
 * client is how a screen ends up promising a saving the debit does not honour.
 */

export interface SheetPlan {
  planId: string;
  size: string;
  headline: string;
  detail: string | null;
  validity: string;
  price: number;
  /** What the wallet is actually debited. Absent on an older server — falls back to `price`. */
  payable?: number;
  discount?: number;
  discountPercent?: number | null;
  bucket: string;
}

export interface SheetBucket {
  id: string;
  label: string;
  count: number;
}

/** The discounted price and the saving, exactly as the server priced them. */
export function planPricing(p: SheetPlan): { payable: number; saved: number; badge: string | null } {
  const payable = p.payable ?? p.price;
  const saved = p.discount ?? Math.max(0, p.price - payable);
  const badge =
    saved > 0
      ? p.discountPercent
        ? `Save ${p.discountPercent}%`
        : `Save ₦${saved.toLocaleString()}`
      : null;
  return { payable, saved, badge };
}

/** One line of summary for the closed dropdown, e.g. "1.5GB · 30 Days". */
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
  /*
   * `null` means "All". Local to the sheet: it is a view filter, not part of the purchase,
   * so it must not survive into the form the customer is filling in — and resetting it on
   * every open would lose the filter mid-comparison, which is why it is state and not a prop.
   */
  const [filter, setFilter] = useState<string | null>(null);

  const visiblePlans = useMemo(
    () => (filter ? plans.filter((p) => p.bucket === filter) : plans),
    [plans, filter],
  );

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.root}>
        {/* Tapping the dimmed area dismisses — the expected gesture for a sheet. */}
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

          {/*
            Duration filter. "All" first and selected by default, because a customer who
            already knows the bundle they want should not have to guess which bucket the
            provider filed it under.
          */}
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
    // Bounded so a long catalogue scrolls inside the sheet instead of covering the screen.
    maxHeight: '82%',
  },
  grip: { alignSelf: 'center', width: 40, height: 4, borderRadius: 2, marginBottom: 12 },
  head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 14 },
  title: { fontFamily: 'Outfit_700Bold', fontSize: 19 },
  filterRow: { flexDirection: 'row', gap: 8, paddingBottom: 14, paddingRight: 4 },
  filterChip: {
    paddingHorizontal: 16,
    height: 36,
    justifyContent: 'center',
    borderWidth: 1.5,
    borderRadius: 999,
  },
  filterChipText: { fontFamily: 'Outfit_600SemiBold', fontSize: 13 },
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
  rowTitle: { fontFamily: 'Outfit_600SemiBold', fontSize: 15 },
  rowValidity: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12.5 },
  rowDetail: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 11.5 },
  rowPrice: { alignItems: 'flex-end', gap: 1 },
  rowAmount: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 15 },
  rowFace: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 10.5, textDecorationLine: 'line-through' },
  rowBadge: { paddingHorizontal: 7, paddingVertical: 2, borderRadius: 999, marginTop: 2 },
  rowBadgeText: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 10 },
  empty: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, textAlign: 'center', paddingVertical: 24 },
});
