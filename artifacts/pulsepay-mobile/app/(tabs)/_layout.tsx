import React from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';
import { useColors } from '@/hooks/useColors';
import { useThemePreference } from '@/context/ThemeContext';
import { Feather } from '@expo/vector-icons';
import { BlurView } from 'expo-blur';
import { Tabs } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { FinMark } from '@/components/brand/FinMark';

/**
 * A tab label that bolds when its tab is focused.
 *
 * Declared once, at module scope, and passed to each `Tabs.Screen` as `tabBarLabel`. It
 * cannot be expressed as a conditional `tabBarLabelStyle` in `screenOptions`, because
 * those options are resolved without knowing which tab is focused — the focused flag is
 * only available to a render function like this one.
 *
 * `color` comes from the navigator, so the active/inactive TINT still lives in
 * `screenOptions` and is not duplicated here; this adds weight on top of it.
 *
 * `maxFontSizeMultiplier` matches the value the old static label inherited: the bar has a
 * computed fixed height, so a label that scales without bound pushes the icon out of it.
 */
const tabLabel =
  (label: string) =>
  ({ focused, color }: { focused: boolean; color: string }) => (
    <Text
      numberOfLines={1}
      maxFontSizeMultiplier={1.2}
      style={{
        color,
        fontFamily: focused ? 'PlusJakartaSans_700Bold' : 'PlusJakartaSans_500Medium',
        fontSize: 11,
        marginBottom: 2,
        textAlign: 'center',
      }}
    >
      {label}
    </Text>
  );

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
        /*
         * Same fix as the root stack's `contentStyle`: react-navigation paints the scene
         * container from its OWN theme, which this app never sets, so it defaulted to the
         * built-in light background and showed as a near-white strip under the content.
         */
        sceneStyle: { backgroundColor: colors.background },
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
        /*
         * The whole content row is the touch target.
         *
         * Without this the pressable is only as tall as the icon-and-label stack, leaving
         * dead pixels between the top of the bar and the icon — a near-miss on a tab reads
         * as an unresponsive app rather than as a missed tap. `flex: 1` fills the row that
         * `height - paddingBottom` reserves, so every tab is the full height of the bar
         * above the safe-area inset and the five targets are exactly equal in width.
         */
        tabBarItemStyle: {
          flex: 1,
          paddingTop: 6,
        },
        /*
         * Bold the active label as well as tinting it — see `tabLabel` below.
         *
         * Tint alone carried the entire selected state, and coral against
         * `mutedForeground` at 11pt is a weak signal — weaker still for anyone who cannot
         * separate those two hues. Weight is a second, non-colour channel saying the same
         * thing, which is what makes the state legible rather than merely present.
         *
         * It has to be a `tabBarLabel` render function rather than a conditional
         * `tabBarLabelStyle`, because `screenOptions` is resolved once and does not know
         * which tab is focused.
         */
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
          tabBarLabel: tabLabel('Home'),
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
          tabBarLabel: tabLabel('Money'),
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
          tabBarLabel: tabLabel('Fin'),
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
          tabBarLabel: tabLabel('Cards'),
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
          tabBarLabel: tabLabel('Services'),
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
