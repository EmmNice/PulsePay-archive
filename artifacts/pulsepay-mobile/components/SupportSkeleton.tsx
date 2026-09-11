/**
 * One skeleton for the support centre, with the real screen's geometry.
 *
 * ## The defect this exists for
 *
 * Reported: *"support screen doesn't load automatically, it loads one after the other — I thought you
 * fixed this issue on all PulsePay app"*.
 *
 * It was not a waterfall. The three server-driven sections all start together and none waits on
 * another. What made it look sequential is that each had its OWN loading gate, and the three gates
 * reserved three different heights:
 *
 *   · the notice banner reserved 150px and then collapsed to 0 for the vast majority of accounts,
 *     which have no active notice — and it sits at the TOP, so its collapse dragged the whole screen
 *     up;
 *   · the topic taxonomy showed a centred spinner ~24px tall, then replaced it with three rows of
 *     92px tiles — about 300px appearing at once, under the banner;
 *   · "My feedback" had a four-way branch whose spinner, empty card and populated row are all
 *     different heights again.
 *
 * So the screen moved three times, and each move happened after the customer's eye had settled. Three
 * independently honest loading states add up to a dishonest screen.
 *
 * ## Why the heights are duplicated and not shared
 *
 * The same trade `DashboardSkeleton` makes, for the same reason: sharing them means exporting a
 * `StyleSheet` from a screen module, which drags `react-native` into anything that wants to read a
 * number. `supportPaintGate.test.ts` makes the duplication safe by failing when the two drift.
 */
import { memo } from 'react';
import { StyleSheet, View } from 'react-native';

import { useColors } from '@/hooks/useColors';

/** Matches `PromoBanner`'s `styles.reserved`. */
export const SUPPORT_SKELETON_BANNER_HEIGHT = 150;
/** Matches `styles.topicTile.minHeight` on the support screen. */
export const SUPPORT_SKELETON_TILE_HEIGHT = 92;
/**
 * Eight categories plus "More" — three rows of three, exactly as the real grid fills.
 *
 * A count and not a row count, so this stays correct if `TOPIC_LIMIT` changes: the tiles wrap
 * themselves at 31.5% width, the same as the real ones.
 */
export const SUPPORT_SKELETON_TILE_COUNT = 9;
/**
 * Matches the "My feedback" summary row: `paddingVertical: 15` twice plus a 34px icon.
 *
 * The populated row is the height to reserve, not the empty-state card. A customer with no cases sees
 * a card of roughly the same height, and a customer with cases is the one whose screen was moving.
 */
export const SUPPORT_SKELETON_FEEDBACK_HEIGHT = 64;

function Block({
  height,
  radius = 12,
  width,
}: {
  height: number;
  radius?: number;
  width?: number | string;
}) {
  const colors = useColors();
  return (
    <View
      style={[
        { height, borderRadius: radius, backgroundColor: colors.muted },
        width === undefined ? null : ({ width } as object),
      ]}
    />
  );
}

/**
 * @param reserveBanner Whether to hold the notice banner's 150px open.
 *
 * Passed in, never assumed. Most accounts have no active notice, and reserving 150px for something
 * that will never arrive is its own layout bug — just a static one. The caller decides using the same
 * predicate `PromoBanner` will decide with a moment later, off the same cache entry, so the two
 * cannot disagree.
 */
export const SupportSkeleton = memo(function SupportSkeleton({
  reserveBanner = false,
}: {
  reserveBanner?: boolean;
}) {
  return (
    <View
      style={styles.root}
      accessibilityLabel="Loading the support centre"
      accessible
      testID="support-skeleton"
    >
      {reserveBanner ? <Block height={SUPPORT_SKELETON_BANNER_HEIGHT} radius={16} /> : null}

      {/*
        The topic grid. `space-between` and `rowGap: 10` on a 31.5% tile, copied from the real
        grid — the tiles have to wrap onto the same three rows or the reserved height is wrong.
      */}
      <View style={styles.grid}>
        {Array.from({ length: SUPPORT_SKELETON_TILE_COUNT }).map((_, i) => (
          <Block key={i} height={SUPPORT_SKELETON_TILE_HEIGHT} radius={16} width="31.5%" />
        ))}
      </View>

      {/* "My feedback": the section heading, then the one summary row. */}
      <View style={styles.section}>
        <Block height={18} width={110} radius={6} />
        <Block height={SUPPORT_SKELETON_FEEDBACK_HEIGHT} radius={16} />
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  /* `gap: 24` matches the support screen's `content` gap, so blocks sit where sections will. */
  root: { gap: 24 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', rowGap: 10 },
  /* `gap: 12` matches `styles.section` on the screen. */
  section: { gap: 12 },
});
