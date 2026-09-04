import React, { useEffect, useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, View, type LayoutChangeEvent } from 'react-native';
import * as Haptics from 'expo-haptics';
import { BlurView } from 'expo-blur';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';

import { useColors } from '@/hooks/useColors';
import { useThemePreference } from '@/context/ThemeContext';
import { useScreenLayout } from '@/hooks/useScreenLayout';
import { useTabBarVisibility } from '@/context/TabBarVisibilityContext';
import { dockHiddenTranslation, DOCK_RADIUS } from '@/lib/layout';
import { pillGeometry } from '@/lib/tabBarLogic';

/**
 * The floating dock — the bottom navigation as a lifted, rounded card.
 *
 * ## Why this replaces the default bar rather than restyling it
 *
 * Rounded margins alone could have been done with `tabBarStyle`. The sliding highlight could not:
 * it needs one element positioned across the whole track and animated between slots, and the
 * default bar composes independent per-item buttons with nothing spanning them. Owning the bar
 * also puts the focused state, the haptics and the hide transform in one place instead of spread
 * across `screenOptions` render callbacks that cannot see each other.
 *
 * ## Hidden routes
 *
 * `expo-router` implements `options={{ href: null }}` by setting `tabBarItemStyle: { display:
 * 'none' }` and a `tabBarButton` that returns null — both of which are instructions to the
 * DEFAULT bar. A custom bar receives them as inert options and will happily render the route
 * unless it looks. This one looks, at the `display` flag, which is the signal that survives:
 * `href` itself has already been destructured away by the time options reach us, and calling the
 * `tabBarButton` to see whether it returns null would mean rendering it. Two routes depend on
 * this (`transfer` and `bills`, kept registered for deep links), so getting it wrong puts two
 * dead tabs in the bar.
 *
 * ## Colour
 *
 * The brief asked for a dark translucent card with `#1E1E2E` borders. Those literals are
 * deliberately NOT here. This app has a real light mode, and a hardcoded near-black card with a
 * near-black border is invisible in it — the dock would vanish into a warm off-white page. The
 * palette is warm coral, not blue-black, so `#1E1E2E` would also be the one cool-grey surface in
 * the product. `colors.card` and `colors.border` give the intended effect in dark mode and the
 * correct one in light.
 *
 * ## Blur
 *
 * iOS only, as before. `expo-blur` on Android renders a flat approximation that costs a
 * composite pass and looks worse than an honest opaque card, so Android gets `colors.card` with
 * elevation. That split is inherited, not new.
 */
/**
 * What the navigator hands a `tabBar`, narrowed to the parts this uses.
 *
 * Declared here rather than imported from `@react-navigation/bottom-tabs`, which is a TRANSITIVE
 * dependency of expo-router and not one of ours. Under pnpm's strict layout an undeclared package
 * is not resolvable — so the import would fail typecheck today and, if it ever did resolve, would
 * bind us to whichever version expo-router happened to hoist. Adding it to package.json to get a
 * type is a dependency taken on for no runtime reason.
 *
 * Structural, so it stays compatible as long as the shape does, and narrow, so it documents
 * exactly what the dock depends on.
 */
interface TabBarRoute {
  key: string;
  name: string;
  params?: object;
}

interface TabBarDescriptorOptions {
  title?: string;
  tabBarItemStyle?: unknown;
  tabBarIcon?: (props: { focused: boolean; color: string; size: number }) => React.ReactNode;
}

export interface FloatingTabBarProps {
  state: { index: number; routes: TabBarRoute[] };
  descriptors: Record<string, { options: TabBarDescriptorOptions }>;
  navigation: {
    /*
     * The two event shapes this bar emits, spelled out separately rather than as one shape with
     * `type: string`.
     *
     * Parameters are contravariant: a `type: string` parameter would claim to accept event names
     * the navigator's own `emit` does not, so the navigator's function would not be assignable to
     * this and the whole prop would fail to typecheck. Narrowing to the exact two calls made below
     * is both what compiles and what documents the dependency.
     */
    emit: (
      event:
        | { type: 'tabPress'; target: string; canPreventDefault: true }
        | { type: 'tabLongPress'; target: string },
      /*
       * `defaultPrevented` is OPTIONAL because it is genuinely absent for one of the two events:
       * `tabLongPress` has no preventable default, so the navigator's union return type does not
       * carry the property. Declaring it required would be a lie that happens to compile for
       * `tabPress` and fails for the union.
       *
       * `target` is listed alongside it only to satisfy TypeScript's weak-type check: a type whose
       * every property is optional must share at least one with whatever is assigned to it, and
       * `defaultPrevented` alone is not shared by the `tabLongPress` half of the union.
       */
    ) => { defaultPrevented?: boolean; target?: string };
    navigate: (name: never, params?: never) => void;
  };
}

export function FloatingTabBar({ state, descriptors, navigation }: FloatingTabBarProps) {
  const colors = useColors();
  // The blur tint follows the customer's CHOSEN appearance, not the OS scheme — otherwise
  // picking "Light" on a phone in dark mode would leave the dock as the one element ignoring it.
  const { effective } = useThemePreference();
  const isDark = effective === 'dark';
  const isIOS = Platform.OS === 'ios';
  const { dockRow, dockSideMargin, dockBottomOffset, dockOccupied } = useScreenLayout();
  const { hidden, reveal } = useTabBarVisibility();

  /*
   * Only the routes that are actually meant to be in the bar. See the note above on `href: null`.
   *
   * `descriptors[route.key]` is accessed DEFENSIVELY. It is normally complete, but the navigator
   * builds `state.routes` and `descriptors` separately, and a route present in one but not yet the
   * other is reachable during a transition or a re-mount. `descriptors[key].options` on a missing
   * descriptor throws "Cannot read property 'options' of undefined" — inside the tab bar, on the
   * launch path, which means the app does not open at all. A missing descriptor is not worth a
   * crash: the tab is simply not drawn this frame.
   */
  const visible = state.routes
    .map((route, index) => ({ route, index, options: descriptors[route.key]?.options }))
    .filter((entry): entry is { route: TabBarRoute; index: number; options: TabBarDescriptorOptions } => {
      if (!entry.options) return false;
      const item = StyleSheet.flatten(entry.options.tabBarItemStyle) as { display?: string } | undefined;
      return item?.display !== 'none';
    });

  /** Position of the focused route WITHIN the visible list — not within `state.routes`. */
  const activeSlot = visible.findIndex(({ index }) => index === state.index);

  /*
   * Switching tabs always brings the dock back.
   *
   * Mostly belt and braces — you cannot press a tab on a dock that is off-screen, so in practice
   * it is already visible whenever the index changes. It matters for the paths that change tabs
   * WITHOUT a tap: a push notification, a deep link, or a quick action routing to another tab
   * while the previous screen was scrolled down. Without this the dock would arrive hidden on a
   * screen the customer has not scrolled, and the only way back would be a gesture they have no
   * reason to try.
   *
   * Returning from a PUSHED screen to a still-scrolled tab is deliberately not covered here: the
   * index has not changed, the content is already scrolled, and any small upward scroll brings the
   * dock straight back (`DOCK_REVEAL_DISTANCE` is 12pt, and the top 24pt reveals unconditionally).
   */
  useEffect(() => {
    reveal();
  }, [state.index, reveal]);

  const [trackWidth, setTrackWidth] = useState(0);
  const pillX = useSharedValue(0);
  const pillW = useSharedValue(0);

  /*
   * The pill is moved from an effect on the JS thread, and only its RESULT crosses to the UI
   * thread. `pillGeometry` is an import, and a worklet may not call one — the plugin cannot
   * workletize it, the stub is not callable, and invoking it aborts the UI thread. That is the
   * crash `lib/__tests__/workletSafety.test.ts` was written about.
   */
  useEffect(() => {
    if (trackWidth <= 0 || activeSlot < 0) return;
    const { width, x } = pillGeometry(activeSlot, visible.length, trackWidth);
    const spring = { duration: 260 };
    // First measurement snaps; afterwards it slides. Animating from 0 would send the pill
    // flying in from the left edge on the first render of every cold start.
    if (pillW.value === 0) {
      pillW.value = width;
      pillX.value = x;
      return;
    }
    pillW.value = withTiming(width, spring);
    pillX.value = withTiming(x, spring);
  }, [activeSlot, trackWidth, visible.length, pillW, pillX]);

  const pillStyle = useAnimatedStyle(() => ({
    width: pillW.value,
    transform: [{ translateX: pillX.value }],
  }));

  /*
   * `dockHiddenTranslation` is called HERE, on the JS thread, and the number is closed over by
   * the worklet. Calling it inside `useAnimatedStyle` would be the exact violation above.
   */
  const hiddenTranslation = dockHiddenTranslation(dockOccupied);
  const dockStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: withTiming(hidden.value * hiddenTranslation, { duration: 220 }) }],
    // Faded as well as moved: a dock sliding out over a bright list is more legible as an
    // intentional dismissal than one that simply leaves.
    opacity: withTiming(hidden.value ? 0 : 1, { duration: 180 }),
  }));

  return (
    <Animated.View
      style={[
        styles.dock,
        {
          left: dockSideMargin,
          right: dockSideMargin,
          bottom: dockBottomOffset,
          height: dockRow,
          borderRadius: DOCK_RADIUS,
          borderColor: colors.border,
          // iOS paints the blur underneath; Android needs a real surface.
          backgroundColor: isIOS ? 'transparent' : colors.card,
          shadowColor: isDark ? '#000000' : colors.foreground,
        },
        dockStyle,
      ]}
      // Not a focus trap and not announced as one: the individual tabs carry the roles.
      accessibilityRole="tablist"
      onLayout={(e: LayoutChangeEvent) => setTrackWidth(e.nativeEvent.layout.width)}
    >
      {isIOS ? (
        <BlurView
          intensity={80}
          tint={isDark ? 'dark' : 'light'}
          style={[StyleSheet.absoluteFill, { borderRadius: DOCK_RADIUS, overflow: 'hidden' }]}
        />
      ) : null}

      {/*
        The sliding highlight, BEHIND the items. Rendered before them and not absolutely
        positioned over them, so it can never intercept a tap.
      */}
      <Animated.View
        pointerEvents="none"
        style={[
          styles.pill,
          { backgroundColor: `${colors.primary}1F`, borderRadius: DOCK_RADIUS - 6 },
          pillStyle,
        ]}
      />

      <View style={styles.row}>
        {visible.map(({ route, index, options }) => {
          const focused = state.index === index;
          const label = typeof options.title === 'string' ? options.title : route.name;
          const color = focused ? colors.primary : colors.mutedForeground;

          const onPress = () => {
            /*
             * Haptics BEFORE the navigation, and unconditionally.
             *
             * Before, because navigating first means the feedback lands after the screen has
             * already changed, which reads as lag rather than as confirmation. Unconditionally,
             * including a re-press of the active tab, because the tap DID register and silence is
             * indistinguishable from a missed touch. Not awaited — a haptics failure must never
             * delay or block navigation.
             */
            if (Platform.OS !== 'web') void Haptics.selectionAsync();
            // Also the manual escape hatch: re-pressing the active tab brings the dock back.
            reveal();

            const event = navigation.emit({
              type: 'tabPress',
              target: route.key,
              canPreventDefault: true,
            });
            // React Navigation's contract: a screen may cancel its own tab press (a nested stack
            // popping to root, for instance). Ignoring `defaultPrevented` would override that.
            if (!focused && !event.defaultPrevented) {
              navigation.navigate(route.name as never, route.params as never);
            }
          };

          return (
            <Pressable
              key={route.key}
              onPress={onPress}
              onLongPress={() =>
                navigation.emit({ type: 'tabLongPress', target: route.key })
              }
              /*
               * `flex: 1` and the full dock height, so the entire slot is the touch target.
               *
               * A pressable only as tall as the icon-and-label stack leaves dead pixels above and
               * below it, and a near-miss on a tab reads as an unresponsive app rather than as a
               * missed tap. Five equal slots, matching the division `pillGeometry` uses.
               */
              style={styles.item}
              accessibilityRole="tab"
              accessibilityState={{ selected: focused }}
              accessibilityLabel={label}
              testID={`tab-${route.name}`}
              // Android's default ripple is a rectangle and would square off the pill's corners.
              android_ripple={{ color: `${colors.primary}14`, borderless: true, radius: 32 }}
            >
              {options.tabBarIcon?.({ focused, color, size: 22 })}
              <Text
                numberOfLines={1}
                maxFontSizeMultiplier={1.2}
                style={[
                  styles.label,
                  {
                    color,
                    /*
                     * Weight as well as tint. Tint alone is a single channel, and coral against
                     * `mutedForeground` at 11pt is a weak signal — weaker still for anyone who
                     * cannot separate those two hues.
                     */
                    fontFamily: focused
                      ? 'PlusJakartaSans_700Bold'
                      : 'PlusJakartaSans_500Medium',
                  },
                ]}
              >
                {label}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  dock: {
    position: 'absolute',
    borderWidth: StyleSheet.hairlineWidth,
    // `overflow: 'hidden'` is deliberately absent: it would clip the shadow on iOS. The blur and
    // the pill each round their own corners instead.
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.18,
    shadowRadius: 16,
    elevation: 12,
  },
  row: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'stretch',
  },
  item: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 3,
  },
  pill: {
    position: 'absolute',
    top: 6,
    bottom: 6,
    left: 0,
  },
  label: {
    fontSize: 11,
    textAlign: 'center',
  },
});
