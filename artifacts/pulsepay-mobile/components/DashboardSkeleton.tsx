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
/** Matches `styles.actionIcon`. */
export const SKELETON_ACTION_HEIGHT = 56;
/** Matches the two-line reservation in `styles.actionLabel`. */
const SKELETON_ACTION_LABEL_HEIGHT = 28;
/** Matches the icon that determines the quick-services toggle row height. */
const SKELETON_ACTION_TOGGLE_HEIGHT = 16;
/** A section heading — "Quick services", "Recent activity". Matches `sectionTitle`'s 16pt line. */
const SKELETON_SECTION_TITLE_HEIGHT = 18;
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
      <View style={styles.primarySections}>
        {/* Balance card */}
        <Block height={SKELETON_BALANCE_HEIGHT} radius={20} />

        {/*
          Collapsed quick services: the section HEADER, then one complete row.

          The header is above the grid because that is where the real screen puts it. The
          expansion control used to be a centred block UNDER the row, and this mirrored that; if
          only one of the two moved, the grid would jump by the header's height at the moment the
          data landed — which is the single class of bug this component exists to prevent.
        */}
        <View>
          <View style={styles.actionsHeader}>
            <Block height={SKELETON_SECTION_TITLE_HEIGHT} width={110} radius={6} />
            <Block height={SKELETON_ACTION_TOGGLE_HEIGHT} width={48} radius={6} />
          </View>
          <View style={styles.actions}>
            {Array.from({ length: 4 }).map((_, i) => (
              <View key={i} style={styles.actionItem}>
                <Block height={SKELETON_ACTION_HEIGHT} width={56} radius={16} />
                <Block height={SKELETON_ACTION_LABEL_HEIGHT} width={48} radius={6} />
              </View>
            ))}
          </View>
        </View>

        {showBanner ? <Block height={SKELETON_BANNER_HEIGHT} radius={16} /> : null}
      </View>

      {/* Recent activity: the section heading, then the rows. */}
      <View style={styles.section}>
        <Block height={SKELETON_SECTION_TITLE_HEIGHT} width={120} radius={6} />
        {Array.from({ length: SKELETON_TX_ROWS }).map((_, i) => (
          <Block key={i} height={SKELETON_TX_HEIGHT} radius={8} />
        ))}
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  /* Preserve the dashboard's global rhythm outside the three primary sections. */
  root: { gap: 20 },
  /* Matches `styles.primarySections` on the dashboard. */
  primarySections: { gap: 16 },
  actions: { flexDirection: 'row', flexWrap: 'wrap' },
  actionItem: { width: '25%', alignItems: 'center', gap: 8 },
  /* Matches `styles.sectionHeader` on the dashboard, so the grid does not move on data arrival. */
  actionsHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingBottom: 8,
  },
  section: { gap: 10 },
});
