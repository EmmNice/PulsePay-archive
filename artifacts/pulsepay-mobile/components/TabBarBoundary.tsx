import React from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import colors from '@/constants/colors';

/**
 * An error boundary around the bottom navigation, with a working bar as the fallback.
 *
 * ## Why this exists
 *
 * A floating dock OTA was published and the app stopped opening on Android. The tab bar is on the
 * launch path — `(tabs)/_layout.tsx` renders it before any screen — so **anything** that throws
 * inside it takes the whole app down, and the customer sees a process that dies on the splash
 * screen with no message and no way in. There is no route to safety from there: no back gesture,
 * no error screen, nothing to tap.
 *
 * That is a disproportionate consequence, and it is the real defect. Navigation chrome is
 * decoration around the app; a bug in a sliding highlight or a blur backdrop should cost you the
 * animation, not the product. Whatever the specific line was, the class of failure has to be
 * contained — otherwise the next visual flourish in the bar is another launch outage.
 *
 * ## Why the fallback is a real bar and not a message
 *
 * An error boundary that renders `null` here would leave the app open and *unnavigable*, which for
 * a five-tab app is barely better than a crash. So the fallback is a plain, working tab bar:
 * labels, correct safe-area inset, real navigation. It is deliberately built from nothing but
 * `react-native` primitives and a static palette — no Reanimated, no BlurView, no haptics, no
 * theme context, no layout hook. Every one of those is a dependency the dock has and therefore a
 * dependency that might be what failed, and a fallback that shares the suspect's dependencies is
 * not a fallback.
 *
 * `constants/colors` is a plain object literal, not a hook, so it cannot throw and does not need a
 * provider above it. The fallback uses the dark palette unconditionally: it cannot read the
 * customer's theme preference without the context that may be the thing that broke, and dark is
 * the app's default.
 */
interface Props {
  children: React.ReactNode;
  /** Rendered instead of the fallback bar when navigation is unavailable too. */
  routes?: Array<{ key: string; name: string; label: string }>;
  onSelect?: (name: string) => void;
  activeName?: string;
}

interface State {
  failed: boolean;
}

export class TabBarBoundary extends React.Component<Props, State> {
  state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    /*
     * Logged, not swallowed. This is the only trace of a tab-bar failure that will ever exist on a
     * release build — there is no dev overlay and no dev-only warning — so `console.error` here is
     * what a `logcat` or a bug report can be searched for. It deliberately names the component so
     * it is greppable.
     */
    console.error(
      '[TabBarBoundary] The bottom navigation threw and has been replaced with the fallback bar. ' +
        'The app is usable; the dock is not. Error:',
      error?.message ?? error,
      info?.componentStack ?? '',
    );
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <FallbackTabBar
        routes={this.props.routes ?? []}
        activeName={this.props.activeName}
        onSelect={this.props.onSelect}
      />
    );
  }
}

/**
 * The bar of last resort. `react-native` primitives only, by design — see the note above.
 *
 * `useSafeAreaInsets` is the single hook used, because a bar that ignores the inset sits under the
 * Android navigation bar and is genuinely untappable on a gesture-nav device, which would defeat
 * the point. It comes from `react-native-safe-area-context`, which is mounted at the app root far
 * above the tab group, so it is not a dependency that a tab-bar bug could have broken.
 */
function FallbackTabBar({
  routes,
  activeName,
  onSelect,
}: {
  routes: Array<{ key: string; name: string; label: string }>;
  activeName?: string;
  onSelect?: (name: string) => void;
}) {
  const insets = useSafeAreaInsets();
  const palette = colors.dark;
  const row = Platform.OS === 'ios' ? 49 : 56;

  if (routes.length === 0) {
    /*
     * Navigation itself is unavailable, so there is nothing honest to draw. A strip of chrome with
     * dead buttons would be worse than none: it invites taps that do nothing. The app is still
     * open and every in-screen control still works.
     */
    return null;
  }

  return (
    <View
      style={[
        styles.bar,
        {
          height: row + insets.bottom,
          paddingBottom: insets.bottom,
          backgroundColor: palette.card,
          borderTopColor: palette.border,
        },
      ]}
      accessibilityRole="tablist"
    >
      {routes.map((r) => {
        const focused = r.name === activeName;
        return (
          <Pressable
            key={r.key}
            onPress={() => onSelect?.(r.name)}
            style={styles.item}
            accessibilityRole="tab"
            accessibilityState={{ selected: focused }}
            accessibilityLabel={r.label}
            testID={`fallback-tab-${r.name}`}
          >
            <Text
              numberOfLines={1}
              maxFontSizeMultiplier={1.2}
              style={[
                styles.label,
                { color: focused ? palette.primary : palette.mutedForeground },
              ]}
            >
              {r.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    flexDirection: 'row',
    alignItems: 'stretch',
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  item: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  // No custom fontFamily: an unloaded font is one more thing that can fail, and this bar exists
  // for the case where something already has.
  label: { fontSize: 11, fontWeight: '600', textAlign: 'center' },
});
