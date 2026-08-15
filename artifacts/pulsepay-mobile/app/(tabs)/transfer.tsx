import React from 'react';
import { Platform, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { router } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Feather } from '@expo/vector-icons';
import { useColors } from '@/hooks/useColors';

interface Option {
  icon: keyof typeof Feather.glyphMap;
  title: string;
  subtitle: string;
  route: string;
  color: string;
}

const OPTIONS: Option[] = [
  {
    icon: 'users',
    title: 'Send to PulsePay',
    subtitle: 'Transfer to another PulsePay user instantly',
    route: '/send-internal',
    color: '#D86552', // Pulse Coral — brand leads the category palette
  },
  {
    icon: 'globe',
    title: 'Bank Transfer',
    subtitle: 'Send to any Nigerian bank account',
    route: '/send-external',
    color: '#7C3AED',
  },
  {
    icon: 'plus-circle',
    title: 'Add Money',
    subtitle: 'Fund your wallet via bank transfer or card',
    route: '/add-money',
    color: '#059669',
  },
];

export default function TransferScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  const topPad = Platform.OS === 'web' ? 67 : insets.top;

  return (
    <ScrollView
      style={[styles.flex, { backgroundColor: colors.background }]}
      contentContainerStyle={[styles.content, { paddingTop: topPad + 20 }]}
      showsVerticalScrollIndicator={false}
    >
      <Text style={[styles.heading, { color: colors.foreground }]}>Transfer</Text>
      <Text style={[styles.sub, { color: colors.mutedForeground }]}>
        Move money to anyone, anywhere
      </Text>

      <View style={styles.list}>
        {OPTIONS.map((opt) => (
          <TouchableOpacity
            key={opt.route}
            style={[styles.card, { backgroundColor: colors.card, borderColor: colors.border, borderRadius: colors.radius }]}
            onPress={() => router.push(opt.route as any)}
            activeOpacity={0.8}
          >
            <View style={[styles.iconWrap, { backgroundColor: `${opt.color}15` }]}>
              <Feather name={opt.icon} size={24} color={opt.color} />
            </View>
            <View style={styles.info}>
              <Text style={[styles.title, { color: colors.foreground }]}>{opt.title}</Text>
              <Text style={[styles.desc, { color: colors.mutedForeground }]}>{opt.subtitle}</Text>
            </View>
            <Feather name="chevron-right" size={18} color={colors.mutedForeground} />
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
  list: { gap: 10 },
  card: { flexDirection: 'row', alignItems: 'center', padding: 16, borderWidth: StyleSheet.hairlineWidth, gap: 14 },
  iconWrap: { width: 48, height: 48, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  info: { flex: 1, gap: 3 },
  title: { fontFamily: 'PlusJakartaSans_600SemiBold', fontSize: 15 },
  desc: { fontFamily: 'PlusJakartaSans_400Regular', fontSize: 13, lineHeight: 18 },
});
