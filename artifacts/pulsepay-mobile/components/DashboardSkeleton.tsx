import { memo } from 'react';
import { StyleSheet, View } from 'react-native';

import { useColors } from '@/hooks/useColors';

export const SKELETON_BALANCE_HEIGHT = 160;
export const SKELETON_BANNER_HEIGHT = 150;
export const SKELETON_ACTION_HEIGHT = 56;
const SKELETON_ACTION_LABEL_HEIGHT = 28;
const SKELETON_ACTION_TOGGLE_HEIGHT = 16;
const SKELETON_SECTION_TITLE_HEIGHT = 18;
export const SKELETON_TX_HEIGHT = 56;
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

export const DashboardSkeleton = memo(function DashboardSkeleton({
  showBanner = false,
}: {
  showBanner?: boolean;
}) {
  return (
    <View style={styles.root} accessibilityLabel="Loading your dashboard" accessible>
      <View style={styles.primarySections}>
        {}
        <Block height={SKELETON_BALANCE_HEIGHT} radius={20} />

        {}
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

      {}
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
  root: { gap: 20 },
  primarySections: { gap: 16 },
  actions: { flexDirection: 'row', flexWrap: 'wrap' },
  actionItem: { width: '25%', alignItems: 'center', gap: 8 },
  actionsHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingBottom: 8,
  },
  section: { gap: 10 },
});
