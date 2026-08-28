import React from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import { useColors } from '@/hooks/useColors';
import { useThemePreference } from '@/context/ThemeContext';
import { Feather } from '@expo/vector-icons';
import { BlurView } from 'expo-blur';
import { Tabs } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { FinMark } from '@/components/brand/FinMark';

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
        Fin takes the slot Pay used to hold.

        Pay was a hub with exactly two rows — "Send money" and "Add money" — and both
        are already buttons on the balance card on Home (components/BalanceCard.tsx),
        one tap from launch. So the tab was spending a fifth of the bar on a menu to
        reach two things that were never more than one tap away.

        Fin is the opposite case: it is the only part of the product that can answer
        "where is my money going", and it was buried two levels down, behind a row in
        the Money tab and a row in Services.

        The mark is the same on both platforms rather than an SF Symbol on iOS and a
        Feather glyph on Android, because unlike the other four this one is a LOGO. A
        per-OS substitute would mean Fin had no consistent identity.
      */}
      <Tabs.Screen
        name="fin"
        options={{
          title: 'Fin',
          tabBarIcon: ({ color, focused }) => (
            <FinMark
              size={22}
              color={color}
              variant={focused ? 'fill' : 'line'}
              // In the solid state the F is cut out of the coral block, so it has to be
              // filled with whatever the bar is actually painted — which on iOS is a
              // blur over the page, hence the theme background rather than white.
              knockout={colors.background}
            />
          ),
        }}
      />
      {/*
        Pay is REACHABLE but no longer a tab, for the reasons above. `href: null` keeps
        the route registered — `lib/homeActions.ts` has a Transfer quick action pointing
        at it and `lib/notificationsLogic.ts` maps `/transfer` deep links here — while
        taking it out of the bar.
      */}
      <Tabs.Screen name="transfer" options={{ href: null }} />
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
