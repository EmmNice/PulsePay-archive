import React from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import { useColors } from '@/hooks/useColors';
import { useThemePreference } from '@/context/ThemeContext';
import { Feather } from '@expo/vector-icons';
import { BlurView } from 'expo-blur';
import { Tabs } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useScreenLayout } from '@/hooks/useScreenLayout';

export default function TabLayout() {
  const colors = useColors();
  // The blur tint must follow the customer's CHOSEN appearance, not the raw OS
  // scheme — otherwise picking "Light" while the phone itself is in dark mode
  // would still blur the tab bar dark, the one visual element that ignored the
  // preference everything else in the app now respects.
  const { effective } = useThemePreference();
  const isDark = effective === 'dark';
  const isIOS = Platform.OS === 'ios';
  const isWeb = Platform.OS === 'web';
  const { tabBarHeight, bottomPad } = useScreenLayout();

  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: colors.primary,
        tabBarInactiveTintColor: colors.mutedForeground,
        tabBarStyle: {
          position: 'absolute',
          backgroundColor: isIOS ? 'transparent' : colors.background,
          borderTopWidth: isWeb ? StyleSheet.hairlineWidth : 0,
          borderTopColor: colors.border,
          elevation: 0,
          // `height` is the whole bar and `paddingBottom` is reserved inside it,
          // so the icons sit in `tabBarHeight - bottomPad` — the content row —
          // and the inset stays clear for the home indicator or nav bar.
          paddingBottom: isWeb ? 4 : bottomPad,
          height: tabBarHeight,
        },
        tabBarLabelStyle: {
          fontFamily: 'PlusJakartaSans_500Medium',
          fontSize: 11,
          marginBottom: 2,
        },
        tabBarBackground: () =>
          isIOS ? (
            <BlurView
              intensity={100}
              tint={isDark ? 'dark' : 'light'}
              style={StyleSheet.absoluteFill}
            />
          ) : (
            <View style={[StyleSheet.absoluteFill, { backgroundColor: colors.background, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border }]} />
          ),
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: 'Home',
          tabBarIcon: ({ color, size }) =>
            isIOS ? (
              <SymbolView name="house" tintColor={color} size={size ?? 24} />
            ) : (
              <Feather name="home" size={22} color={color} />
            ),
        }}
      />
      {/*
        Money — "where did my money go". This is the tab mobile was missing
        entirely, while spending a slot on "Bills" (see below).
      */}
      <Tabs.Screen
        name="money"
        options={{
          title: 'Money',
          tabBarIcon: ({ color, size }) =>
            isIOS ? (
              <SymbolView name="banknote" tintColor={color} size={size ?? 24} />
            ) : (
              <Feather name="dollar-sign" size={22} color={color} />
            ),
        }}
      />
      {/*
        Pay. The file is still `transfer.tsx` so existing deep links and the
        notification route map keep resolving; only the customer-facing label
        changed, to match web's "Pay" tab.
      */}
      <Tabs.Screen
        name="transfer"
        options={{
          title: 'Pay',
          tabBarIcon: ({ color, size }) =>
            isIOS ? (
              <SymbolView name="arrow.right.arrow.left" tintColor={color} size={size ?? 22} />
            ) : (
              <Feather name="send" size={22} color={color} />
            ),
        }}
      />
      {/*
        Bills is REACHABLE but no longer a tab.
        `href: null` keeps the route registered — `lib/notificationsLogic.ts`
        maps airtime/data/electricity/cable/bill notifications to
        `/(tabs)/bills`, so deleting it would break those deep links — while
        taking it out of the bar, where it was a duplicate: its four options are
        already the first four Quick Actions on Home, and it is also listed
        under Services.
      */}
      <Tabs.Screen name="bills" options={{ href: null }} />
      <Tabs.Screen
        name="cards"
        options={{
          title: 'Cards',
          tabBarIcon: ({ color, size }) =>
            isIOS ? (
              <SymbolView name="creditcard" tintColor={color} size={size ?? 22} />
            ) : (
              <Feather name="credit-card" size={22} color={color} />
            ),
        }}
      />
      {/*
        Services. File stays `more.tsx` for the same deep-link reason as
        `bills` above (notificationsLogic maps /vaults and subscription
        notifications to `/(tabs)/more`); the label matches web's "Services".
      */}
      <Tabs.Screen
        name="more"
        options={{
          title: 'Services',
          tabBarIcon: ({ color, size }) =>
            isIOS ? (
              <SymbolView name="square.grid.2x2" tintColor={color} size={size ?? 22} />
            ) : (
              <Feather name="grid" size={22} color={color} />
            ),
        }}
      />
    </Tabs>
  );
}
