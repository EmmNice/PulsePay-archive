/**
 * One skeleton for the whole dashboard, with the real screen's geometry.
 *
 * ## Why one, and why it mirrors the layout so exactly
 *
 * The screen previously grew its own placeholders piecemeal: a 160px grey box for the balance,
 * five 56px bars for transactions, and nothing at all for the banner or the quick actions.
 * Each was revealed by its own query, so the dashboard assembled in four steps — and because
 * the banner and the quick actions had no placeholder, the steps MOVED everything below them.
 *
 * Every block here is the same height as the thing it stands in for, so the transition from
 * skeleton to content changes pixels and not positions. That is the difference between a screen
 * that feels like it is loading and one that feels like it is stalling: the customer's eye has
 * already settled on where the balance will be.
 *
 * The heights are duplicated from the dashboard's stylesheet rather than shared, and that is a
 * real cost — `dashboardSkeletonGeometry.test.ts` exists to make the duplication safe by
 * failing when the two drift apart. Sharing them would mean exporting a stylesheet from a
 * screen module, which drags `react-native` into anything that wants to read a number.
 */
import { memo } from 'react';
import { StyleSheet, View } from 'react-native';

import { useColors } from '@/hooks/useColors';

/** Matches `styles.balanceSkeleton` on the dashboard. */
export const SKELETON_BALANCE_HEIGHT = 160;
/** Matches `PromoBanner`'s `styles.image`. See the note on reserving its space. */
export const SKELETON_BANNER_HEIGHT = 150;
/** Matches `styles.actionIcon` (56) plus the two reserved label lines. */
export const SKELETON_ACTION_HEIGHT = 56;
/** Matches `styles.txSkeleton`. */
export const SKELETON_TX_HEIGHT = 56;
/** Matches `HOME_RECENT_TX_COUNT`'s row count on the dashboard. */
export const SKELETON_TX_ROWS = 5;

function Block({ height, radius = 12, width }: { height: number; radius?: number; width?: number | string }) {
  const colors = useColors();
  return (
    <View
      style={[
        {
          height,
          borderRadius: radius,
          backgroundColor: colors.muted,
        },
        width === undefined ? null : ({ width } as object),
      ]}
    />
  );
}

/**
 * @param showBanner Whether to reserve the promo banner's slot.
 *
 * Passed in rather than assumed because the banner is genuinely optional — most accounts have
 * no active campaign — and reserving 150px for something that will never arrive is its own
 * layout bug, just a static one.
 */
export const DashboardSkeleton = memo(function DashboardSkeleton({
  showBanner = false,
}: {
  showBanner?: boolean;
}) {
  return (
    <View style={styles.root} accessibilityLabel="Loading your dashboard" accessible>
      {/* Balance card */}
      <Block height={SKELETON_BALANCE_HEIGHT} radius={20} />

      {showBanner ? <Block height={SKELETON_BANNER_HEIGHT} radius={16} /> : null}

      {/*
        Quick actions. Four tiles at 25% width, matching the real row — this block had no
        placeholder at all before, which is why the actions appearing shoved the recent
        activity down the page.
      */}
      <View style={styles.actions}>
        {Array.from({ length: 4 }).map((_, i) => (
          <View key={i} style={styles.actionItem}>
            <Block height={SKELETON_ACTION_HEIGHT} width={56} radius={16} />
          </View>
        ))}
      </View>

      {/* Recent activity: the section heading, then the rows. */}
      <View style={styles.section}>
        <Block height={18} width={120} radius={6} />
        {Array.from({ length: SKELETON_TX_ROWS }).map((_, i) => (
          <Block key={i} height={SKELETON_TX_HEIGHT} radius={8} />
        ))}
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  /* `gap: 20` matches the dashboard's `content` gap, so blocks sit where cards will. */
  root: { gap: 20 },
  actions: { flexDirection: 'row', flexWrap: 'wrap' },
  actionItem: { width: '25%', alignItems: 'center' },
  section: { gap: 10 },
});
