import React from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { AppIcon } from '@/components/AppIcon';
import { useScreenLayout } from '@/hooks/useScreenLayout';

interface PayTile {
  icon: keyof typeof Feather.glyphMap;
  label: string;
  route: string;
}

interface PaySection {
  title: string;
  tiles: PayTile[];
}

/**
 * Every payment, grouped by what it is for, as a grid of square tiles. Colours come from the theme;
 * nothing here carries its own hex value.
 */
const PAY_SECTIONS: PaySection[] = [
  {
    title: 'Essentials',
    tiles: [
      { icon: 'phone', label: 'Airtime', route: '/airtime' },
      { icon: 'wifi', label: 'Data', route: '/data-plans' },
      { icon: 'zap', label: 'Electricity', route: '/electricity' },
      { icon: 'tv', label: 'Cable TV', route: '/cable' },
    ],
  },
  {
    title: 'Cards and gifts',
    tiles: [
      { icon: 'credit-card', label: 'Cards', route: '/(tabs)/cards' },
      { icon: 'award', label: 'Gift Cards', route: '/gift-cards' },
    ],
  },
  {
    title: 'Manage',
    tiles: [{ icon: 'repeat', label: 'Subscriptions', route: '/subscriptions' }],
  },
];

export default function BillsScreen() {
  const colors = useColors();
  const { topPad, tabBarClearance } = useScreenLayout();

  return (
    <ScrollView
      style={[styles.flex, { backgroundColor: colors.background }]}
      contentContainerStyle={[styles.content, { paddingTop: topPad + 12 }]}
      showsVerticalScrollIndicator={false}
    >
      <Text style={[styles.heading, { color: colors.foreground }]}>Pay</Text>

      {PAY_SECTIONS.map((section) => (
        <View key={section.title} style={styles.section}>
          <Text style={[styles.sectionTitle, { color: colors.foreground }]}>{section.title}</Text>
          <View style={styles.grid}>
            {section.tiles.map((t) => (
              <View key={t.route} style={styles.cell}>
                <TouchableOpacity
                  style={[styles.tile, { backgroundColor: colors.card, borderColor: colors.border }]}
                  onPress={() => router.push(t.route as any)}
                  activeOpacity={0.7}
                  accessibilityRole="button"
                  accessibilityLabel={t.label}
                >
                  <AppIcon name={t.icon} size={22} color={colors.foreground} />
                  <Text
                    style={[styles.tileLabel, { color: colors.foreground }]}
                    numberOfLines={1}
                    adjustsFontSizeToFit
                    minimumFontScale={0.85}
                    maxFontSizeMultiplier={1.15}
                  >
                    {t.label}
                  </Text>
                </TouchableOpacity>
              </View>
            ))}
          </View>
        </View>
      ))}

      <View style={{ height: tabBarClearance }} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 16, gap: 22 },
  heading: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 17, textAlign: 'center', marginBottom: 2 },
  section: { gap: 10 },
  sectionTitle: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 15 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', marginHorizontal: -4, rowGap: 8 },
  cell: { width: '25%', paddingHorizontal: 4 },
  tile: {
    aspectRatio: 1,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    paddingHorizontal: 4,
  },
  tileLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 12 },
});
