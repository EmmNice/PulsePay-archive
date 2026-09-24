import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const MOBILE = resolve(__dirname, '../..');
const WEB = resolve(MOBILE, '../pulsepay-web');

const read = (rel: string) => readFileSync(resolve(MOBILE, rel), 'utf8');

const code = (rel: string) =>
  read(rel)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');

describe('the native splash hands over to the reveal, not to a blank screen', () => {
  it('_layout.tsx no longer hides the splash when fonts resolve', () => {
    const layout = code('app/_layout.tsx');
    expect(layout).not.toContain('SplashScreen.hideAsync');
    expect(layout).toContain('SplashScreen.preventAutoHideAsync()');
  });

  it('the reveal hides it from its own first committed frame', () => {
    const reveal = code('components/LaunchReveal.tsx');
    expect(reveal).toContain('SplashScreen.hideAsync');
    expect(reveal).toContain('onLayout={onFirstFrame}');
  });

  it('never lets a failed hide crash the launch', () => {
    expect(read('components/LaunchReveal.tsx')).toMatch(/hideAsync\(\)\s*\.catch/);
  });
});

describe('where the reveal is mounted', () => {
  const layout = code('app/_layout.tsx');

  it('is a sibling of the lock gate in the root layout, not a screen', () => {
    expect(layout).toContain('<LaunchReveal />');
    const lockAt = layout.indexOf('<AppLockGate>');
    const revealAt = layout.indexOf('<LaunchReveal />');
    expect(lockAt).toBeGreaterThan(-1);
    expect(revealAt).toBeGreaterThan(lockAt);
  });

  it('sits inside ThemeProvider, because the reveal reads theme colours', () => {
    const themeAt = layout.indexOf('<ThemeProvider>');
    expect(themeAt).toBeGreaterThan(-1);
    expect(layout.indexOf('<LaunchReveal />')).toBeGreaterThan(themeAt);
    expect(code('components/LaunchReveal.tsx')).toContain('useColors');
  });

  it('renders above the lock gate overlays so a signed-in cold start does not double up', () => {
    const reveal = code('components/LaunchReveal.tsx');
    expect(reveal).toContain('zIndex: 2000');
    expect(reveal).toContain('elevation: 2000');
  });
});

describe('the reveal cannot get in the way', () => {
  const reveal = code('components/LaunchReveal.tsx');

  it('never intercepts touches', () => {
    expect(reveal).toContain("pointerEvents=\"none\"");
  });

  it('is hidden from assistive technology', () => {
    expect(reveal).toContain('accessibilityElementsHidden');
    expect(reveal).toContain('importantForAccessibility="no-hide-descendants"');
  });

  it('cancels every animation on unmount', () => {
    const cancels = reveal.match(/cancelAnimation\(/g) ?? [];
    expect(cancels.length).toBeGreaterThanOrEqual(7);
  });

  it('does not block on the session check to start animating', () => {
    expect(reveal).toContain('shouldHandOff');
    expect(reveal).toContain('authResolved={!isLoading}');
  });
});

describe('reduced motion', () => {
  const reveal = code('components/LaunchReveal.tsx');

  it('is read from the OS before the first frame', () => {
    expect(reveal).toContain('AccessibilityInfo.isReduceMotionEnabled');
    expect(reveal).toContain('variantFor');
  });

  it('falls back to the full sequence if the query fails', () => {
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
    expect(reveal).not.toContain('expo-blur');
    expect(reveal).not.toContain('BlurView');
  });

  it('does not animate letterSpacing on the wordmark', () => {
    expect(reveal).not.toMatch(/letterSpacing:\s*interpolate/);
    expect(reveal).toMatch(/translateX:\s*interpolate\(wordmark\.value/);
  });

  it('animates view transforms rather than SVG attributes', () => {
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
    expect(index).not.toContain('ActivityIndicator');
    expect(index).toContain('backgroundColor: colors.background');
  });

  it('owns the two-way destination decision: login or the app', () => {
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
    expect(code('app/(auth)/login.tsx')).toContain('<Logo size="md" />');
  });

  it('the emergence is timed from the shared timeline, not a magic number', () => {
    const emergence = code('components/LaunchEmergence.tsx');
    expect(emergence).toContain('launchTimeline');
    expect(emergence).toContain('EASE_ENTRANCE');
  });
});

describe('every copy of the mark still draws the same logo', () => {
  const PATHS = {
    bowl: 'M32 5.5 L48.5 22 A11 11 0 0 1 52 29.9 V37 A11 11 0 0 1 48.5 45 L37.5 56 V39.4 L43.6 33.3 A2.6 2.6 0 0 0 43.6 29.6 L32 18 Z',
    face: 'M32 5.5 L15.5 22 A11 11 0 0 0 12 29.9 V40.6 L32 20.6 Z',
    descender: 'M12 47.2 L32 27.2 V43.8 L12 63.8 Z',
  };

  const sources: Array<[string, string]> = [
    ['mobile Logo.tsx', read('components/Logo.tsx')],
    ['mobile AnimatedPulsePayMark.tsx', read('components/brand/AnimatedPulsePayMark.tsx')],
    ['web pre-React shell', readFileSync(resolve(WEB, 'shell/shells.mjs'), 'utf8')],
    ['mobile lib/brandMark.ts', read('lib/brandMark.ts')],
    ['web markPaths.ts', readFileSync(resolve(WEB, 'src/components/brand/markPaths.ts'), 'utf8')],
  ];

  it.each(sources)('%s carries all three planes verbatim', (_name, source) => {
    for (const d of Object.values(PATHS)) {
      expect(source).toContain(d);
    }
  });

  it.each(sources)('%s draws on the same 64x64 viewBox', (_name, source) => {
    expect(source).toMatch(
      /viewBox=(?:"0 0 64 64"|\{`0 0 \$\{VIEWBOX\} \$\{VIEWBOX\}`\})|MARK_VIEWBOX = ['"]0 0 64 64['"]/,
    );
  });

  it.each([
    ['mobile', read('components/PulsePayMark.tsx'), '@/lib/brandMark'],
    [
      'web',
      readFileSync(resolve(WEB, 'src/components/brand/PulsePayMark.tsx'), 'utf8'),
      './markPaths',
    ],
  ])('%s PulsePayMark reads the geometry rather than restating it', (_name, source, from) => {
    expect(source).toContain('PULSEPAY_MARK_PATHS');
    expect(source).toContain(from);
    for (const d of Object.values(PATHS)) expect(source).not.toContain(d);
  });

  it('agrees on which plane is which, not just on the coordinates', () => {
    const mobile = read('lib/brandMark.ts');
    const web = readFileSync(resolve(WEB, 'src/components/brand/markPaths.ts'), 'utf8');
    expect(mobile).toContain("face: 'right',");
    expect(web).toContain('face: "right",');
    expect((mobile.match(/face: 'left',/g) ?? []).length).toBe(2);
    expect((web.match(/face: "left",/g) ?? []).length).toBe(2);
  });
});
