/**
 * The bottom navigation must not be able to stop the app opening.
 *
 * ## What happened
 *
 * A floating dock was published as an OTA and the app stopped opening on Android. The tab bar is on
 * the launch path — `(tabs)/_layout.tsx` renders it before any screen — so anything that throws
 * inside it takes down the whole process. The customer sees the splash and then nothing: no
 * message, no error screen, no back gesture, nothing to tap. There is no route to safety from
 * there, and no way for them to reach a setting that would help.
 *
 * The specific line mattered less than the shape of the failure. A sliding highlight, a blur
 * backdrop and a haptic tap are decoration; none of them is worth the product. So the fix is
 * containment, verified here, rather than one more careful reading of the component that broke.
 *
 * ## Why these are source assertions
 *
 * No component tests are possible in this app — React Native's Flow-typed source defeats the
 * Vitest transform, which is the same reason `workletSafety.test.ts` is written the way it is. So
 * the boundary's *behaviour* under a throw cannot be exercised here. What can be checked, and what
 * actually went wrong, is structural: that the boundary is mounted around the bar, that its
 * fallback shares none of the suspect's dependencies, and that the defensive access which would
 * have prevented one of the two hazards is present.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const MOBILE = join(__dirname, '..', '..');
const raw = (rel: string) => readFileSync(join(MOBILE, rel), 'utf8');
const code = (rel: string) =>
  raw(rel)
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

const BOUNDARY = code('components/TabBarBoundary.tsx');
const LAYOUT = code('app/(tabs)/_layout.tsx');
const DOCK = code('components/FloatingTabBar.tsx');

describe('the boundary is mounted where it matters', () => {
  it('wraps the tab bar the navigator renders', () => {
    // Not the screens — the BAR. Wrapping anything else leaves the launch path exposed.
    expect(LAYOUT).toMatch(/<TabBarBoundary/);
    expect(LAYOUT).toMatch(/<FloatingTabBar \{\.\.\.props\} \/>\s*<\/TabBarBoundary>/);
  });

  it('catches errors rather than only logging them', () => {
    // `componentDidCatch` alone does not stop a re-throw; `getDerivedStateFromError` is what
    // actually swaps in the fallback.
    expect(BOUNDARY).toMatch(/static getDerivedStateFromError/);
    expect(BOUNDARY).toMatch(/componentDidCatch/);
  });

  it('leaves a greppable trace, because a release build has no other', () => {
    // There is no dev overlay on a release build. This console line is what a logcat or a bug
    // report can be searched for.
    expect(BOUNDARY).toMatch(/console\.error\(\s*'\[TabBarBoundary\]/);
  });
});

describe('the fallback shares none of the dock\'s dependencies', () => {
  /*
   * The point of the whole exercise. A fallback that imports Reanimated is no use when Reanimated
   * is what failed — it would throw on the way to rendering the recovery and the app would still
   * not open.
   */
  it.each([
    ['react-native-reanimated', 'the animation library the dock depends on'],
    ['expo-blur', 'the backdrop, which is native and platform-specific'],
    ['expo-haptics', 'native, and pointless in a fallback'],
    ['expo-symbols', 'iOS-only native icons'],
    ['@/hooks/useColors', 'a hook needing the theme context, which may be the failure'],
    ['@/hooks/useScreenLayout', 'the layout hook the dock geometry comes from'],
    ['@/context/TabBarVisibilityContext', 'the context the dock throws without'],
    ['@/lib/tabBarLogic', 'the dock\'s geometry and scroll rule'],
  ])('does not import %s — %s', (mod) => {
    expect(BOUNDARY, `${mod} must not be a dependency of the recovery path`).not.toContain(mod);
  });

  it('reads the palette as a plain object, not through a hook', () => {
    // `constants/colors` is an object literal: it cannot throw and needs no provider above it.
    expect(BOUNDARY).toMatch(/import colors from '@\/constants\/colors'/);
    expect(BOUNDARY).not.toMatch(/useColors\(/);
  });

  it('uses no custom fontFamily', () => {
    // An unloaded font is one more thing that can fail, and this bar exists for the case where
    // something already has.
    expect(BOUNDARY).not.toMatch(/fontFamily/);
  });
});

describe('the fallback is navigable, not just non-crashing', () => {
  it('renders real tabs wired to navigation', () => {
    /*
     * An error boundary rendering `null` would leave the app open and UNNAVIGABLE, which for a
     * five-tab app is barely better than a crash.
     */
    expect(BOUNDARY).toMatch(/onSelect\?\.\(r\.name\)/);
    expect(LAYOUT).toMatch(/onSelect=\{\(name\) => props\.navigation\.navigate/);
  });

  it('is handed the same five tabs the dock shows', () => {
    // Same `href: null` filter, so recovery does not surface the two deep-link-only routes.
    expect(LAYOUT).toMatch(/display \?\? undefined\) !== 'none'/);
  });

  it('respects the bottom inset, or it would be untappable', () => {
    // A bar ignoring the inset sits under the Android navigation bar on a gesture-nav device.
    expect(BOUNDARY).toMatch(/useSafeAreaInsets/);
    expect(BOUNDARY).toMatch(/paddingBottom: insets\.bottom/);
  });

  it('draws nothing at all rather than dead buttons when there are no routes', () => {
    // Chrome with buttons that do nothing invites taps and is worse than no chrome.
    expect(BOUNDARY).toMatch(/routes\.length === 0/);
  });
});

describe('the descriptor hazard that could produce this crash', () => {
  it('the dock accesses descriptors defensively', () => {
    /*
     * `state.routes` and `descriptors` are built separately by the navigator, and a route present in
     * one but not yet the other is reachable during a transition or a re-mount.
     * `descriptors[key].options` on a missing descriptor throws inside the tab bar, on the launch
     * path — so the app does not open. A missing descriptor is not worth a crash.
     */
    expect(DOCK).toMatch(/descriptors\[route\.key\]\?\.options/);
    expect(DOCK, 'an unguarded descriptor read is the hazard').not.toMatch(
      /descriptors\[route\.key\]\.options/,
    );
  });

  it('and drops a route with no descriptor instead of rendering it', () => {
    expect(DOCK).toMatch(/if \(!entry\.options\) return false/);
  });

  it('the layout guards the same access when building the fallback list', () => {
    // The recovery path must not be able to throw for the same reason the dock did.
    expect(LAYOUT).toMatch(/props\.descriptors\[r\.key\]\?\.options/);
  });
});
