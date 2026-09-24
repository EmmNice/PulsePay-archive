import { memo } from 'react';
import { StyleSheet, View } from 'react-native';

import { useColors } from '@/hooks/useColors';

export const SUPPORT_SKELETON_BANNER_HEIGHT = 150;
export const SUPPORT_SKELETON_TILE_HEIGHT = 92;
export const SUPPORT_SKELETON_TILE_COUNT = 9;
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

      {}
      <View style={styles.grid}>
        {Array.from({ length: SUPPORT_SKELETON_TILE_COUNT }).map((_, i) => (
          <Block key={i} height={SUPPORT_SKELETON_TILE_HEIGHT} radius={16} width="31.5%" />
        ))}
      </View>

      {}
      <View style={styles.section}>
        <Block height={18} width={110} radius={6} />
        <Block height={SUPPORT_SKELETON_FEEDBACK_HEIGHT} radius={16} />
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  root: { gap: 24 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', rowGap: 10 },
  section: { gap: 12 },
});
