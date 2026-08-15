import React from 'react';
import { Platform, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';

interface BillOption {
  icon: keyof typeof Feather.glyphMap;
  title: string;
  subtitle: string;
  route: string;
  color: string;
}

const BILL_OPTIONS: BillOption[] = [
  {
    icon: 'phone',
    title: 'Airtime',
    subtitle: 'Buy airtime for any network',
    route: '/airtime',
    color: '#D86552', // Pulse Coral — brand leads the category palette
  },
  {
    icon: 'wifi',
    title: 'Data',
    subtitle: 'Purchase data bundles',
    route: '/data-plans',
    color: '#7C3AED',
  },
  {
    icon: 'zap',
    title: 'Electricity',
    subtitle: 'Pay prepaid & postpaid electricity',
    route: '/electricity',
    color: '#F59E0B',
  },
  {
    icon: 'tv',
    title: 'Cable TV',
    subtitle: 'Pay DStv, GOtv, StarTimes',
    route: '/cable',
    color: '#059669',
  },
];

export default function BillsScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const topPad = Platform.OS === 'web' ? 67 : insets.top;

  return (
    <ScrollView
      style={[styles.flex, { backgroundColor: colors.background }]}
      contentContainerStyle={[styles.content, { paddingTop: topPad + 20 }]}
      showsVerticalScrollIndicator={false}
    >
      <Text style={[styles.heading, { color: colors.foreground }]}>Pay Bills</Text>
      <Text style={[styles.sub, { color: colors.mutedForeground }]}>
        Utilities, airtime, and more
      </Text>

      <View style={styles.grid}>
        {BILL_OPTIONS.map((opt) => (
          <TouchableOpacity
            key={opt.route}
            style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}
            onPress={() => router.push(opt.route as any)}
            activeOpacity={0.8}
          >
            <View style={[styles.iconWrap, { backgroundColor: `${opt.color}15`, borderRadius: 16 }]}>
              <Feather name={opt.icon} size={28} color={opt.color} />
            </View>
            <Text style={[styles.title, { color: colors.foreground }]}>{opt.title}</Text>
            <Text style={[styles.desc, { color: colors.mutedForeground }]} numberOfLines={2}>
              {opt.subtitle}
            </Text>
          </TouchableOpacity>
        ))}
      </View>

      <View style={{ height: Platform.OS === 'web' ? 34 : insets.bottom + 80 }} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: { paddingHorizontal: 20, gap: 8 },
  heading: { fontFamily: 'Outfit_700Bold', fontSize: 26, letterSpacing: -0.5 },
  sub: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 14, marginBottom: 12 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 12 },
  card: {
    width: '47%',
    padding: 16,
    borderWidth: StyleSheet.hairlineWidth,
    gap: 10,
    alignItems: 'flex-start',
  },
  iconWrap: { width: 56, height: 56, alignItems: 'center', justifyContent: 'center' },
  title: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  desc: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 12, lineHeight: 17 },
});
