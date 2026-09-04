import React from 'react';
import { Platform } from 'react-native';
import { useColors } from '@/hooks/useColors';
import { Feather } from '@expo/vector-icons';
import { Tabs } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { FloatingTabBar } from '@/components/FloatingTabBar';
import { TabBarVisibilityProvider } from '@/context/TabBarVisibilityContext';
import { TabBarBoundary } from '@/components/TabBarBoundary';
import { FinMark } from '@/components/brand/FinMark';

/*
 * The `tabLabel` render-function helper is GONE, and its behaviour is not.
 *
 * It existed because `screenOptions` is resolved without knowing which tab is focused, so bolding
 * the active label could not be expressed as a conditional `tabBarLabelStyle` and had to be a
 * per-screen render callback. `FloatingTabBar` draws the labels itself and does know, so the
 * weight switch lives there — one place instead of five call sites that had to agree.
 *
 * `title` is now what the bar reads for the label text, which is why every screen below keeps
 * one. Deleting a `title` would leave a tab labelled with its file name.
 */

export default function TabLayout() {
  const colors = useColors();
  const isIOS = Platform.OS === 'ios';

  return (
    <TabBarVisibilityProvider>
    <Tabs
      /*
       * A custom bar, because the sliding highlight cannot be expressed through `tabBarStyle`:
       * it needs one element spanning the whole track, and the default bar composes independent
       * per-item buttons with nothing across them. See components/FloatingTabBar.tsx.
       */
      /*
       * Wrapped in an error boundary, and that is not belt-and-braces.
       *
       * The tab bar is on the LAUNCH path — it renders before any screen — so anything that throws
       * inside it takes the whole app down and the customer sees a process that dies on the splash
       * with no message and nothing to tap. That is a wildly disproportionate consequence for a
       * bug in a sliding highlight, and it has already cost one launch outage. The boundary
       * contains the class of failure, not one instance of it: the fallback is a plain working bar
       * built from `react-native` primitives alone, so it cannot share whatever dependency failed.
       */
      tabBar={(props) => (
        <TabBarBoundary
          routes={props.state.routes
            .filter((r) => {
              const opts = props.descriptors[r.key]?.options as any;
              // Same `href: null` filter the dock uses, so the fallback shows the same five tabs.
              return opts && (opts.tabBarItemStyle?.display ?? undefined) !== 'none';
            })
            .map((r) => ({
              key: r.key,
              name: r.name,
              label: (props.descriptors[r.key]?.options as any)?.title ?? r.name,
            }))}
          activeName={props.state.routes[props.state.index]?.name}
          onSelect={(name) => props.navigation.navigate(name as never)}
        >
          <FloatingTabBar {...props} />
        </TabBarBoundary>
      )}
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: colors.primary,
        tabBarInactiveTintColor: colors.mutedForeground,
        /*
         * Zeroes the height the navigator REPORTS, not the bar it renders.
         *
         * `BottomTabView` renders the `tabBar` prop unconditionally for a bottom bar, so this does
         * not hide the dock. What it does is make `getTabBarHeight` — which seeds the value behind
         * `useBottomTabBarHeight()` — return nothing. That value is only ever updated by the
         * DEFAULT bar calling back through `BottomTabBarHeightCallbackContext`, which a custom bar
         * does not, so without this it would sit for ever at whatever a notional flat bar would
         * have measured.
         *
         * Nothing in this app reads `useBottomTabBarHeight()` today — screens clear the dock with
         * `tabBarClearance`, derived from its real geometry in lib/layout.ts. This is here so that
         * if anything ever does, it gets 0 rather than a plausible-looking wrong number.
         */
        tabBarStyle: { display: 'none' },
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
              /*
               * `colors.card`, not `colors.background`.
               *
               * In the focused state the F is cut OUT of a coral block, so the cut-out has to be
               * filled with whatever is actually painted behind it — and that is now the dock's own
               * surface, not the page. It was `colors.background` because the old bar was painted
               * with the page background; against a floating card that would put a stripe of page
               * colour through the middle of the letter.
               */
              knockout={colors.card}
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
    </TabBarVisibilityProvider>
  );
}
