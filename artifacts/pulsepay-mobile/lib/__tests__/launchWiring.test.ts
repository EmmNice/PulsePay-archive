/**
 * How the launch reveal is wired in.
 *
 * The sequence's arithmetic is tested by calling it (`launchSequence.test.ts`). What
 * cannot be tested that way is the wiring — where the component is mounted, when the
 * native splash is hidden, whether the overlay swallows touches. Those are React Native
 * source files, which this suite's transform cannot load, so they are asserted as text.
 * That is the same approach the existing screen tests take, and it is the only reason
 * these are string assertions rather than renders.
 *
 * Each one stands in for a bug that a screenshot would not catch.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const MOBILE = resolve(__dirname, '../..');
const WEB = resolve(MOBILE, '../pulsepay-web');

const read = (rel: string) => readFileSync(resolve(MOBILE, rel), 'utf8');

/** Assertions about behaviour must not be satisfied — or broken — by a comment. */
const code = (rel: string) =>
  read(rel)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');

describe('the native splash hands over to the reveal, not to a blank screen', () => {
  it('_layout.tsx no longer hides the splash when fonts resolve', () => {
    /*
     * The old chain: splash hidden on `fontsLoaded` → bare background View while
     * DeviceIntegrityGate resolved → AppLockGate spinner → a second spinner on
     * index.tsx → login. Five states, three of them indistinguishable from a stall.
     */
    const layout = code('app/_layout.tsx');
    expect(layout).not.toContain('SplashScreen.hideAsync');
    // …but it must still PREVENT the auto-hide, or there is nothing to hand over.
    expect(layout).toContain('SplashScreen.preventAutoHideAsync()');
  });

  it('the reveal hides it from its own first committed frame', () => {
    const reveal = code('components/LaunchReveal.tsx');
    expect(reveal).toContain('SplashScreen.hideAsync');
    /*
     * From `onLayout`, not an effect: an effect runs after commit but can still precede
     * the frame being presented on Android, which is exactly where a flash would appear.
     */
    expect(reveal).toContain('onLayout={onFirstFrame}');
  });

  it('never lets a failed hide crash the launch', () => {
    expect(read('components/LaunchReveal.tsx')).toMatch(/hideAsync\(\)\s*\.catch/);
  });
});

describe('where the reveal is mounted', () => {
  const layout = code('app/_layout.tsx');

  it('is a sibling of the lock gate in the root layout, not a screen', () => {
    /*
     * `app/index.tsx` is the obvious home and it is wrong: it `<Redirect>`s, which
     * unmounts it, which would tear the overlay off mid-cross-fade. Mounted here it
     * survives the redirect so the auth screen emerges from underneath.
     */
    expect(layout).toContain('<LaunchReveal />');
    const lockAt = layout.indexOf('<AppLockGate>');
    const revealAt = layout.indexOf('<LaunchReveal />');
    expect(lockAt).toBeGreaterThan(-1);
    expect(revealAt).toBeGreaterThan(lockAt);
  });

  it('sits inside ThemeProvider, because the reveal reads theme colours', () => {
    // `useColors()` throws outside ThemeProvider — this already caused a launch crash
    // once, which is why DeviceIntegrityGate uses useSystemColors instead.
    const themeAt = layout.indexOf('<ThemeProvider>');
    expect(themeAt).toBeGreaterThan(-1);
    expect(layout.indexOf('<LaunchReveal />')).toBeGreaterThan(themeAt);
    expect(code('components/LaunchReveal.tsx')).toContain('useColors');
  });

  it('renders above the lock gate overlays so a signed-in cold start does not double up', () => {
    /*
     * A signed-in cold start fails closed and locks, so the lock screen mounts while the
     * reveal is still playing. Being above it means the reveal covers the lock's own
     * `checking` spinner and cross-fades straight into "PulsePay is locked" — rather than
     * a spinner appearing between two branded screens.
     */
    const reveal = code('components/LaunchReveal.tsx');
    expect(reveal).toContain('zIndex: 2000');
    // Android does not order siblings by zIndex alone.
    expect(reveal).toContain('elevation: 2000');
  });
});

describe('the reveal cannot get in the way', () => {
  const reveal = code('components/LaunchReveal.tsx');

  it('never intercepts touches', () => {
    // The app mounts underneath while this fades. An invisible overlay eating the first
    // press of the login form would be a worse bug than the flash it replaces.
    expect(reveal).toContain("pointerEvents=\"none\"");
  });

  it('is hidden from assistive technology', () => {
    // A decorative curtain. A screen reader user should get the login screen, not a
    // description of a loading animation.
    expect(reveal).toContain('accessibilityElementsHidden');
    expect(reveal).toContain('importantForAccessibility="no-hide-descendants"');
  });

  it('cancels every animation on unmount', () => {
    // Seven shared values; any left running is a leak that keeps the UI thread busy
    // after the component is gone.
    const cancels = reveal.match(/cancelAnimation\(/g) ?? [];
    expect(cancels.length).toBeGreaterThanOrEqual(7);
  });

  it('does not block on the session check to start animating', () => {
    /*
     * `isLoading` waits on a real `/api/auth/me` round trip. The animation must run on
     * its own clock and merely CONSULT auth for the hand-off — gating the start on it
     * would mean a slow network delays the first frame, which is the opposite of the
     * point.
     */
    expect(reveal).toContain('shouldHandOff');
    expect(reveal).toContain('authResolved={!isLoading}');
  });
});

describe('reduced motion', () => {
  const reveal = code('components/LaunchReveal.tsx');

  it('is read from the OS before the first frame', () => {
    // Starting the full sequence and then swapping to the still one mid-flight would be
    // more jarring than either variant on its own.
    expect(reveal).toContain('AccessibilityInfo.isReduceMotionEnabled');
    expect(reveal).toContain('variantFor');
  });

  it('falls back to the full sequence if the query fails', () => {
    // A failed accessibility query is not a reason to deny someone the launch.
    expect(reveal).toMatch(/catch[\s\S]{0,200}setVariant\('full'\)/);
  });

  it('drops the rake and the motes entirely, rather than just speeding them up', () => {
    expect(reveal).toContain('!reduced &&');
  });
});

describe('performance choices are the ones that survive a mid-range Android', () => {
  const reveal = code('components/LaunchReveal.tsx');
  const mark = code('components/brand/AnimatedPulsePayMark.tsx');

  it('uses no blur', () => {
    // `expo-blur` is a real cost on mid-range Android for an effect that reads as noise
    // at this scale. Layered gradients give the same depth for a fraction of it.
    expect(reveal).not.toContain('expo-blur');
    expect(reveal).not.toContain('BlurView');
  });

  it('does not animate letterSpacing on the wordmark', () => {
    /*
     * Animating `letterSpacing` re-measures the text every frame. The two halves of the
     * name translate together instead — the same typographic gesture done with a matrix,
     * which the compositor handles without touching layout.
     */
    expect(reveal).not.toMatch(/letterSpacing:\s*interpolate/);
    // The replacement gesture: the two halves translate toward each other.
    expect(reveal).toMatch(/translateX:\s*interpolate\(wordmark\.value/);
  });

  it('animates view transforms rather than SVG attributes', () => {
    // Each plane is its own Animated.View wrapping a static Svg, so a frame is three
    // matrix updates and no SVG re-render.
    expect(mark).toContain('Animated.View');
    expect(mark).toContain('useAnimatedStyle');
    expect(mark).not.toContain('createAnimatedComponent');
  });

  it('drives all motes from one shared clock instead of one timeline each', () => {
    expect(reveal).toMatch(/field:\s*SharedValue<number>/);
  });

  it('loads no asset and makes no request', () => {
    expect(reveal).not.toMatch(/require\(['"]\.\.\/assets/);
    expect(reveal).not.toContain('fetch(');
    expect(reveal).not.toContain('Image');
  });
});

describe('index.tsx no longer shows a spinner', () => {
  const index = code('app/index.tsx');

  it('renders a flat launch-coloured canvas while auth resolves', () => {
    /*
     * The reveal holds until auth resolves, so this is normally never seen. When the
     * reveal gives up on a hung request early, what shows through must be
     * indistinguishable from the reveal's own background — so a slow network degrades to
     * stillness rather than to a spinner.
     */
    expect(index).not.toContain('ActivityIndicator');
    expect(index).toContain('backgroundColor: colors.background');
  });

  it('owns the two-way destination decision: login or the app', () => {
    /*
     * Locking is NOT decided here any more. The biometric branch that sent cold-start
     * biometric users to a separate /(auth)/unlock screen is gone — AppLockGate handles
     * every lock, cold start included, with the one avatar screen. So index only chooses
     * between the login flow and the app.
     */
    expect(index).toContain('/(auth)/login');
    expect(index).toContain('/(tabs)');
    expect(index).not.toContain('/(auth)/unlock');
  });
});

describe('the auth screens receive the hand-off', () => {
  it.each(['app/(auth)/login.tsx', 'app/(auth)/signup.tsx'])(
    '%s settles in as the reveal lifts',
    (file) => {
      expect(code(file)).toContain('LaunchEmergence');
    },
  );

  it('login renders the logo at exactly the size the reveal hands off to', () => {
    // LAUNCH_MARK_HANDOFF_SIZE is 36, which is `Logo size="md"`. If this changed, the
    // mark would appear to jump size at the hand-off.
    expect(code('app/(auth)/login.tsx')).toContain('<Logo size="md" />');
  });

  it('the emergence is timed from the shared timeline, not a magic number', () => {
    const emergence = code('components/LaunchEmergence.tsx');
    expect(emergence).toContain('launchTimeline');
    expect(emergence).toContain('EASE_ENTRANCE');
  });
});

describe('every copy of the mark still draws the same logo', () => {
  /*
   * The mark exists in four places: the two mobile components, the web component, and
   * the web pre-React shell (which cannot import anything, because it paints before the
   * bundle runs). That duplication is structural — React Native cannot import the web
   * component and the shell cannot import at all — and it has already gone wrong once:
   * mobile drew a lightning bolt while web drew this P, two unrelated marks under one
   * name, for months.
   *
   * So the geometry is asserted identical across all four rather than trusted.
   */
  const PATHS = {
    bowl: 'M32 5.5 L48.5 22 A11 11 0 0 1 52 29.9 V37 A11 11 0 0 1 48.5 45 L37.5 56 V39.4 L43.6 33.3 A2.6 2.6 0 0 0 43.6 29.6 L32 18 Z',
    face: 'M32 5.5 L15.5 22 A11 11 0 0 0 12 29.9 V40.6 L32 20.6 Z',
    descender: 'M12 47.2 L32 27.2 V43.8 L12 63.8 Z',
  };

  const sources: Array<[string, string]> = [
    ['mobile Logo.tsx', read('components/Logo.tsx')],
    /*
     * Added when the full receipt needed the mark in ink on a white sheet. `Logo` is
     * theme-driven and would render its wordmark in light grey on that paper in dark mode, so
     * the receipt letterhead uses this single-colour mark instead — and it joins the list
     * rather than being trusted, which is the whole point of this test.
     *
     * It also replaced a FIFTH copy that was sitting unguarded inside `CardItem.tsx`.
     */
    ['mobile PulsePayMark.tsx', read('components/PulsePayMark.tsx')],
    ['mobile AnimatedPulsePayMark.tsx', read('components/brand/AnimatedPulsePayMark.tsx')],
    ['web PulsePayMark.tsx', readFileSync(resolve(WEB, 'src/components/brand/PulsePayMark.tsx'), 'utf8')],
    ['web pre-React shell', readFileSync(resolve(WEB, 'shell/shells.mjs'), 'utf8')],
  ];

  it.each(sources)('%s carries all three planes verbatim', (_name, source) => {
    for (const d of Object.values(PATHS)) {
      expect(source).toContain(d);
    }
  });

  it.each(sources)('%s draws on the same 64x64 viewBox', (_name, source) => {
    expect(source).toMatch(/viewBox=(?:"0 0 64 64"|\{`0 0 \$\{VIEWBOX\} \$\{VIEWBOX\}`\})/);
  });
});
