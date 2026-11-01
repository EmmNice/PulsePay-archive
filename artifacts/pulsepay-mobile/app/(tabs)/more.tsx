import React, { useState } from 'react';
import { ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';
import { AppIcon } from '@/components/AppIcon';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { SERVICE_SECTIONS, filterServices } from '@/lib/homeActions';

/**
 * Services tab: every payment and money feature as square tiles, grouped by section, with a
 * search field that narrows the grid as you type.
 *
 * Account matters live on the More screen behind the profile photo (app/account.tsx).
 */
export default function MoreScreen() {
  const colors = useColors();
  const { topPad, tabBarClearance } = useScreenLayout();
  const [query, setQuery] = useState('');
  const shown = filterServices(query);

  return (
    <ScrollView
      style={[styles.flex, { backgroundColor: colors.background }]}
      contentContainerStyle={[styles.content, { paddingTop: topPad + 12 }]}
      showsVerticalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
    >
      <Text style={[styles.title, { color: colors.foreground }]}>Services</Text>

      <View style={[styles.search, { backgroundColor: colors.card, borderColor: colors.border }]}>
        <Feather name="search" size={17} color={colors.mutedForeground} />
        <TextInput
          value={query}
          onChangeText={setQuery}
          placeholder="Search for anything"
          placeholderTextColor={colors.mutedForeground}
          style={[styles.searchInput, { color: colors.foreground }]}
          autoCorrect={false}
          autoCapitalize="none"
          returnKeyType="search"
          accessibilityLabel="Search services"
          testID="services-search"
        />
        {query.length > 0 ? (
          <TouchableOpacity onPress={() => setQuery('')} hitSlop={8} accessibilityLabel="Clear search">
            <Feather name="x" size={16} color={colors.mutedForeground} />
          </TouchableOpacity>
        ) : null}
      </View>

      {shown.length === 0 ? (
        <Text style={[styles.empty, { color: colors.mutedForeground }]}>
          Nothing matches &ldquo;{query.trim()}&rdquo;.
        </Text>
      ) : null}

      {SERVICE_SECTIONS.map((section) => {
        const tiles = shown.filter((s) => s.section === section);
        if (tiles.length === 0) return null;
        return (
          <View key={section} style={styles.section}>
            <Text style={[styles.sectionTitle, { color: colors.foreground }]}>{section}</Text>
            <View style={styles.grid}>
              {tiles.map((s) => (
                <View key={s.route} style={styles.cell}>
                  <TouchableOpacity
                    style={[styles.tile, { backgroundColor: colors.card, borderColor: colors.border }]}
                    onPress={() => router.push(s.route as any)}
                    activeOpacity={0.7}
                    accessibilityRole="button"
                    accessibilityLabel={s.label}
                    testID={`service-${s.route.replace(/[/()]/g, '')}`}
                  >
                    <AppIcon name={s.icon as keyof typeof Feather.glyphMap} size={22} color={colors.foreground} />
                    <Text
                      style={[styles.tileLabel, { color: colors.foreground }]}
                      numberOfLines={1}
                      adjustsFontSizeToFit
                      minimumFontScale={0.8}
                      maxFontSizeMultiplier={1.15}
                    >
                      {s.label}
                    </Text>
                  </TouchableOpacity>
                </View>
              ))}
            </View>
          </View>
        );
      })}

      <View style={{ height: tabBarClearance }} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 16, gap: 20 },
  title: { fontFamily: 'PlusJakartaSans_700Bold', fontSize: 17, textAlign: 'center' },
  search: {
    height: 48,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
  },
  searchInput: { flex: 1, fontFamily: 'PlusJakartaSans_400Regular', fontSize: 15, paddingVertical: 0 },
  empty: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, textAlign: 'center', paddingVertical: 24 },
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
  tileLabel: { fontFamily: 'PlusJakartaSans_500Medium', fontSize: 11.5 },
});
