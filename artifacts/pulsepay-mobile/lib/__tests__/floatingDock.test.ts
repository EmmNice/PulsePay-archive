/**
 * The floating dock's wiring — the parts no pure-function test can reach.
 *
 * ## Why source assertions
 *
 * There are no component tests in this app. React Native's Flow-typed source defeats the Vitest
 * transform, so nothing here can mount `FloatingTabBar` and inspect a tree; see the docblock in
 * `workletSafety.test.ts`, which exists because a crash slipped through for exactly that reason.
 * The geometry and the auto-hide rule are unit-tested in `tabBarLogic.test.ts`. What is left —
 * which props are attached, which colours are used, whether a worklet calls an import — can only
 * be checked against the source.
 *
 * ## Four guards inherited from `dashboardContrast.test.ts`
 *
 * That file's `describe('the bottom tab bar')` block asserted four properties of the OLD default
 * bar, each recording a real regression: the full-row touch target, no hardcoded 83pt height,
 * weight as well as tint on the active tab, and exactly one absolutely-positioned element so no
 * floating button could sit on top of a tab. Replacing the bar does not retire any of those
 * concerns, so they are restated here against the component that now owns them. They were moved
 * rather than deleted, and rather than left pointing at a file that no longer contains the bar —
 * where they would have silently passed on prose.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const MOBILE = join(__dirname, '..', '..');
/** Comments stripped, so a paragraph describing a behaviour cannot satisfy an assertion about it. */
const code = (rel: string) =>
  readFileSync(join(MOBILE, rel), 'utf8')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

const DOCK = code('components/FloatingTabBar.tsx');
const LAYOUT = code('app/(tabs)/_layout.tsx');
const CONTEXT = code('context/TabBarVisibilityContext.tsx');
const LAYOUT_LIB = code('lib/layout.ts');

describe('the dock is actually mounted', () => {
  it('the tab group supplies it as the navigator\'s tabBar', () => {
    /*
     * Now wrapped in `TabBarBoundary`, so this no longer matches a bare `tabBar={(props) =>
     * <FloatingTabBar`. The property being protected is unchanged — the dock is what the navigator
     * renders as its bar — and the boundary around it is asserted separately in
     * `tabBarBoundary.test.ts`. Loosened to the two facts that matter rather than the exact JSX.
     */
    expect(LAYOUT).toMatch(/tabBar=\{\(props\) => \(/);
    expect(LAYOUT).toMatch(/<FloatingTabBar \{\.\.\.props\} \/>/);
  });

  it('and wraps the group in the visibility provider', () => {
    // Without the provider `useTabBarVisibility` throws and the whole tab group fails to render.
    expect(LAYOUT).toMatch(/<TabBarVisibilityProvider>/);
    expect(LAYOUT).toMatch(/<\/TabBarVisibilityProvider>/);
  });

  it('stops the navigator reporting a height for a bar it no longer draws', () => {
    // A custom bar never calls back through BottomTabBarHeightCallbackContext, so the seeded value
    // would sit for ever at whatever a notional flat bar would have measured.
    expect(LAYOUT).toMatch(/tabBarStyle:\s*\{\s*display:\s*'none'\s*\}/);
  });
});

describe('hidden routes stay out of the bar', () => {
  it('the dock filters on the display flag expo-router sets for href: null', () => {
    /*
     * `href: null` is implemented by expo-router as `tabBarItemStyle: { display: 'none' }` plus a
     * null `tabBarButton` — instructions to the DEFAULT bar, which a custom bar receives as inert
     * options and will happily ignore. Two routes rely on this (`transfer` and `bills`, kept
     * registered for deep links), so missing it puts two dead tabs in the dock.
     */
    expect(DOCK).toMatch(/display\s*!==\s*'none'/);
  });

  it('the two deep-link-only routes are still declared with href: null', () => {
    for (const route of ['transfer', 'bills']) {
      expect(LAYOUT, `${route} must stay registered`).toMatch(
        new RegExp(`name="${route}"[^\\n]*href: null`),
      );
    }
  });

  it('the pill is positioned against the VISIBLE tabs, not every route', () => {
    /*
     * Seven routes are registered and five are shown. Indexing the pill by `state.index` would put
     * it under the wrong tab for anything after the two hidden ones — Cards and Services, which
     * are the last two.
     */
    expect(DOCK).toMatch(/activeSlot/);
    expect(DOCK).toMatch(/pillGeometry\(activeSlot, visible\.length/);
  });
});

describe('inherited: the touch target fills the row', () => {
  it('each tab is flex: 1 and the full height of the dock', () => {
    // A pressable only as tall as the icon+label stack leaves dead pixels, and a near-miss on a
    // tab reads as an unresponsive app rather than as a missed tap.
    expect(DOCK).toMatch(/item:\s*\{[^}]*flex:\s*1/);
    expect(DOCK).toMatch(/row:\s*\{[^}]*flex:\s*1/);
    expect(DOCK).toMatch(/alignItems:\s*'stretch'/);
  });
});

describe('inherited: no hardcoded bar height', () => {
  it('the dock takes every dimension from lib/layout.ts', () => {
    // A fixed 83 was 49 + 34 — one iPhone's row plus its home indicator, right on that device and
    // wrong on every other. The row and the inset stay separate terms.
    expect(DOCK).toMatch(/height:\s*dockRow/);
    expect(DOCK).toMatch(/bottom:\s*dockBottomOffset/);
    expect(DOCK).not.toMatch(/height:\s*\d{2,}/);
    expect(DOCK).not.toMatch(/bottom:\s*\d{2,}/);
  });

  it('and the clearance screens reserve is derived from the dock, not the old bar', () => {
    /*
     * A lifted 60pt pill occupies more than the flat band it replaced — 106pt against 83pt on an
     * iPhone with a home indicator. Clearing `tabBarHeight` would leave the last row of every
     * scrolling screen under the dock: the same unreachable-last-row bug `insets.bottom + 80` had
     * against a bar of 83, reached by a different route.
     */
    expect(LAYOUT_LIB).toMatch(/tabBarClearance:\s*dockOccupied \+ TAB_CONTENT_BREATHING_ROOM/);
  });
});

describe('inherited: the active tab is signalled by weight as well as tint', () => {
  it('bolds the focused label', () => {
    // Tint alone is one channel, and coral against mutedForeground at 11pt is weak — weaker still
    // for anyone who cannot separate those hues.
    expect(DOCK).toMatch(/focused\s*\n?\s*\?\s*'PlusJakartaSans_700Bold'/);
  });

  it('and every visible tab still declares a title for the dock to render', () => {
    /*
     * The dock reads `options.title`. The old bar used a per-screen `tabLabel()` render function,
     * which is gone — so a screen that lost its `title` would now be labelled with its file name
     * rather than falling back to a hand-written label.
     */
    for (const title of ['Home', 'Money', 'Fin', 'Cards', 'Services']) {
      expect(LAYOUT, `${title} has no title`).toMatch(new RegExp(`title: '${title}'`));
    }
    expect(DOCK).toMatch(/options\.title/);
  });
});

describe('inherited: nothing floats on top of the tabs', () => {
  it('the dock is the only absolutely-positioned element in the tab group', () => {
    // A FAB over the bar would sit on two of the five targets.
    expect((LAYOUT.match(/position:\s*'absolute'/g) ?? []).length).toBe(0);
  });

  it('and inside the dock only the pill and the blur are, both non-interactive', () => {
    /*
     * The pill is `pointerEvents="none"` AND rendered before the items rather than over them, so it
     * cannot intercept a tap on the tab it is highlighting — which would make the selected tab the
     * one tab that does not respond.
     */
    expect(DOCK).toMatch(/pointerEvents="none"/);
    const pillAt = DOCK.indexOf('pillStyle,');
    const rowAt = DOCK.indexOf('<View style={styles.row}>');
    expect(pillAt).toBeGreaterThan(-1);
    expect(rowAt).toBeGreaterThan(pillAt);
  });
});

describe('worklet safety, which this app has already been crashed by once', () => {
  /*
   * `findWorkletViolations` sweeps the whole app for this, and it would catch a violation here too.
   * These are the same rule stated positively at the two places in this component where it would
   * have been natural to get wrong, so the intent survives a refactor that moves the code.
   */
  it('the pill is animated from an effect, with geometry computed on the JS thread', () => {
    expect(DOCK).toMatch(/useEffect\(\(\) => \{[\s\S]{0,400}pillGeometry\(/);
  });

  it('no imported helper is called inside useAnimatedStyle', () => {
    for (const block of DOCK.match(/useAnimatedStyle\(\(\) => \(\{[\s\S]*?\}\)\)/g) ?? []) {
      expect(block, 'pillGeometry inside a worklet aborts the UI thread').not.toMatch(/pillGeometry\(/);
      expect(block, 'dockHiddenTranslation inside a worklet aborts the UI thread').not.toMatch(
        /dockHiddenTranslation\(/,
      );
      expect(block, 'nextDockScrollState inside a worklet aborts the UI thread').not.toMatch(
        /nextDockScrollState\(/,
      );
    }
  });

  it('the hide distance is resolved to a number before the worklet closes over it', () => {
    expect(DOCK).toMatch(/const hiddenTranslation = dockHiddenTranslation\(dockOccupied\)/);
  });

  it('the scroll rule runs in JS and only its result crosses threads', () => {
    expect(CONTEXT).toMatch(/nextDockScrollState\(/);
    expect(CONTEXT).not.toMatch(/useAnimatedScrollHandler/);
    expect(CONTEXT).not.toMatch(/'worklet'/);
  });
});

describe('the palette is respected rather than hardcoded', () => {
  it('no #1E1E2E, and no other raw hex surface', () => {
    /*
     * The brief asked for a dark translucent card with `#1E1E2E` borders. This app has a real light
     * mode, where a near-black card with a near-black border is invisible against a warm off-white
     * page — and the palette is warm coral, so `#1E1E2E` would also be the one cool-grey surface in
     * the product. `colors.card` and `colors.border` give the intended effect in dark mode and the
     * correct one in light.
     *
     * `#000000` is allowed for the iOS shadow only: a shadow is not a surface colour, and a tinted
     * shadow on a dark background reads as a glow.
     */
    const hexes = (DOCK.match(/#[0-9A-Fa-f]{6}/g) ?? []).filter((h) => h !== '#000000');
    expect(hexes, `unexpected literal colours: ${hexes.join(', ')}`).toEqual([]);
    expect(DOCK).not.toMatch(/1E1E2E/i);
  });

  it('takes its surface and border from the theme', () => {
    expect(DOCK).toMatch(/colors\.card/);
    expect(DOCK).toMatch(/borderColor:\s*colors\.border/);
  });

  it('follows the customer\'s chosen appearance for the blur tint, not the OS scheme', () => {
    // Otherwise picking "Light" on a phone in dark mode leaves the dock as the one element that
    // ignores the preference — which is the bug the old bar had before ThemeContext was threaded in.
    expect(DOCK).toMatch(/useThemePreference/);
    expect(DOCK).not.toMatch(/useColorScheme/);
  });
});

describe('haptics', () => {
  it('fire on press, before navigating, and are never awaited', () => {
    /*
     * Before, because feedback that lands after the screen has changed reads as lag rather than as
     * confirmation. Not awaited, because a haptics failure must never delay or block navigation.
     */
    const handler = DOCK.slice(DOCK.indexOf('const onPress'), DOCK.indexOf('navigation.emit'));
    expect(handler).toMatch(/void Haptics\.selectionAsync\(\)/);
    expect(handler).not.toMatch(/await Haptics/);
  });

  it('are skipped on web, where expo-haptics has nothing to drive', () => {
    expect(DOCK).toMatch(/Platform\.OS !== 'web'/);
  });
});

describe('the tab press contract is honoured', () => {
  it('respects a screen cancelling its own tab press', () => {
    // A nested stack popping to root does this. Ignoring `defaultPrevented` would override it.
    expect(DOCK).toMatch(/!event\.defaultPrevented/);
    expect(DOCK).toMatch(/canPreventDefault:\s*true/);
  });

  it('does not re-navigate to the tab already focused', () => {
    expect(DOCK).toMatch(/if \(!focused && !event\.defaultPrevented\)/);
  });

  it('still emits tabLongPress, which some screens listen for', () => {
    expect(DOCK).toMatch(/type: 'tabLongPress'/);
  });
});

describe('auto-hide is wired to the screens that scroll', () => {
  it.each(['index', 'money', 'cards', 'more'])('(tabs)/%s drives it', (screen) => {
    const src = code(`app/(tabs)/${screen}.tsx`);
    expect(src).toMatch(/useTabBarScroll/);
    // Spread, so the throttle cannot be attached without the handler or vice versa.
    expect(src, 'the scroll props are not attached to a scrolling view').toMatch(
      /\{\.\.\.tabBarScroll\}/,
    );
  });

  it('fin is exempt, and deliberately so', () => {
    /*
     * A conversation, not a document: it scrolls on every message, it already owns `onScroll` for
     * the scroll-to-bottom pill, and the composer sits exactly where the dock would be — so there
     * is nothing to move out of the way and a great deal of flicker to gain.
     */
    expect(code('app/(tabs)/fin.tsx')).not.toMatch(/useTabBarScroll/);
  });

  it('the throttle is a frame, not the default', () => {
    // Without it, iOS fires `onScroll` once per drag — far too coarse to notice a direction change,
    // which would leave the dock stuck in whichever state it was in.
    expect(CONTEXT).toMatch(/scrollEventThrottle:\s*16/);
  });

  it('a screen outside the provider gets a no-op rather than a crash', () => {
    // Auto-hide is an enhancement. A screen must never fail to render because its navigation
    // container has no dock.
    expect(CONTEXT).toMatch(/ctx\?\.onScroll \?\? noop/);
  });

  it('switching tabs reveals the dock', () => {
    // Covers the paths that change tabs WITHOUT a tap — a push notification or deep link arriving
    // while the previous screen was scrolled down would otherwise land on a dockless screen.
    expect(DOCK).toMatch(/useEffect\(\(\) => \{\s*reveal\(\);\s*\}, \[state\.index, reveal\]\)/);
  });
});
