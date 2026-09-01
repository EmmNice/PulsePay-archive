/**
 * No worklet may call a function imported from another module.
 *
 * ## The crash
 *
 * `components/LaunchReveal.tsx` shipped this:
 *
 *     const lockupStyle = useAnimatedStyle(() => ({
 *       transform: [{ scale: interpolate(exit.value, [0, 1], [1, handoffScale()]) }],
 *     }));
 *
 * `handoffScale` is a plain function from `@workspace/launch-sequence`. The app died on
 * launch on every Android release build — Android's "PulsePay keeps stopping", with no
 * error screen, no crash report and no way in.
 *
 * The worklets Babel plugin workletizes the inline arrow, but it cannot workletize an
 * imported function, and a plain function cannot be cloned into the UI runtime — it
 * arrives as a non-callable stub, and invoking it aborts the UI thread.
 *
 * ## Why the whole toolchain missed it, which is the reason this file exists
 *
 * TypeScript: a number-returning function in a number position is correct, and "which
 * runtime does this call happen on" is not something types express. The bundler: produced
 * a perfectly valid Hermes bundle. Development: Reanimated raises a readable error in
 * `__DEV__`, and that check is compiled OUT of release — so the build that warns is not
 * the build you ship. And there are no component tests here at all, because React
 * Native's Flow-typed source defeats the Vitest transform.
 *
 * So the only gate that can catch it is a source check, and the cost of not having one was
 * an app that would not open.
 *
 * ## Why the detector is unit-tested before it is trusted
 *
 * A source-scanning test that silently matches nothing passes forever and protects
 * nothing. The first block below feeds it the EXACT code that crashed and requires it to
 * object, then feeds it the fix and requires it to stay quiet. Only then is it swept
 * across the app.
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  collectImports,
  explainViolation,
  findWorkletViolations,
} from '../workletSafety';

const MOBILE = join(__dirname, '..', '..');

describe('the detector catches the bug that actually shipped', () => {
  /** Reduced from LaunchReveal.tsx as it was when the app crashed at launch. */
  const CRASHED = `
    import Animated, { interpolate, useAnimatedStyle, useSharedValue } from 'react-native-reanimated';
    import { handoffScale, LAUNCH_MARK_SIZE } from '@/lib/launchSequence';

    export function Sequence() {
      const exit = useSharedValue(0);
      const lockupStyle = useAnimatedStyle(() => ({
        transform: [
          { scale: interpolate(exit.value, [0, 1], [1, handoffScale()]) },
          { translateY: interpolate(exit.value, [0, 1], [0, -18]) },
        ],
      }));
      return lockupStyle;
    }
  `;

  it('reports handoffScale() called inside useAnimatedStyle', () => {
    const found = findWorkletViolations(CRASHED);
    expect(found).toHaveLength(1);
    expect(found[0].callee).toBe('handoffScale');
    expect(found[0].from).toBe('@/lib/launchSequence');
    expect(found[0].context).toBe('useAnimatedStyle()');
  });

  it('stays quiet once the call is hoisted out — the actual fix', () => {
    const FIXED = CRASHED.replace(
      'const lockupStyle = useAnimatedStyle',
      'const handoffTo = handoffScale();\n      const lockupStyle = useAnimatedStyle',
    ).replace('[1, handoffScale()]', '[1, handoffTo]');

    // Guard the fixture itself: an edit that failed to apply would make this assertion
    // pass for the wrong reason. (It did, on the first attempt at writing this test —
    // the detector caught the botched fix, which is the behaviour being relied on.)
    expect(FIXED).toContain('const handoffTo = handoffScale();');
    // Anchored on the CALL, not the identifier — the first `useAnimatedStyle` in the file
    // is in the import list, and slicing from there would include the hoisted line.
    expect(FIXED.slice(FIXED.indexOf('useAnimatedStyle('))).not.toContain('handoffScale()');

    expect(findWorkletViolations(FIXED)).toEqual([]);
  });

  it('does NOT flag interpolate(), which is a Reanimated worklet', () => {
    // The distinction is the SOURCE of the identifier, not its name: everything
    // react-native-reanimated exports for worklet use is itself workletized.
    const found = findWorkletViolations(CRASHED);
    expect(found.map((v) => v.callee)).not.toContain('interpolate');
  });

  it('does NOT flag a captured constant, which serialises fine', () => {
    const ok = `
      import { interpolate, useAnimatedStyle } from 'react-native-reanimated';
      import { LAUNCH_MARK_SIZE } from '@/lib/launchSequence';
      const s = useAnimatedStyle(() => ({
        transform: [{ translateX: interpolate(r.value, [0, 1], [-LAUNCH_MARK_SIZE, LAUNCH_MARK_SIZE]) }],
      }));
    `;
    expect(findWorkletViolations(ok)).toEqual([]);
  });

  it('flags the same mistake in useDerivedValue and a \'worklet\' function', () => {
    const derived = `
      import { useDerivedValue } from 'react-native-reanimated';
      import { compute } from '@/lib/maths';
      const d = useDerivedValue(() => compute(p.value));
    `;
    expect(findWorkletViolations(derived).map((v) => v.callee)).toEqual(['compute']);

    const explicit = `
      import { runOnJS } from 'react-native-reanimated';
      import { format } from '@/lib/formatMoney';
      function onDone(v) {
        'worklet';
        runOnJS(cb)(format(v));
      }
    `;
    expect(findWorkletViolations(explicit).map((v) => v.callee)).toEqual(['format']);
  });

  it('ignores method calls and JS builtins, so it is not noisy enough to be deleted', () => {
    const noisy = `
      import { interpolate, useAnimatedStyle } from 'react-native-reanimated';
      import { thing } from '@/lib/thing';
      const s = useAnimatedStyle(() => {
        const a = Math.min(1, p.value);
        const b = [1, 2].map((x) => x * 2);
        const c = thing.helper(a);
        return { opacity: interpolate(a, [0, 1], [0, 1]) };
      });
    `;
    // `thing.helper(...)` is a method call — deliberately out of scope. Nothing else here
    // is an imported bare call, so there is nothing to report.
    expect(findWorkletViolations(noisy)).toEqual([]);
  });

  it('does not read calls out of comments or strings', () => {
    const commented = `
      import { useAnimatedStyle } from 'react-native-reanimated';
      import { handoffScale } from '@/lib/launchSequence';
      const s = useAnimatedStyle(() => {
        // was: handoffScale()
        /* also not handoffScale() */
        const label = 'handoffScale()';
        return { opacity: 1 };
      });
    `;
    expect(findWorkletViolations(commented)).toEqual([]);
  });

  it('ignores type-only imports, which bind nothing at runtime', () => {
    const imports = collectImports(`
      import type { SharedValue } from 'react-native-reanimated';
      import { type LaunchVariant, variantFor } from '@/lib/launchSequence';
      import * as Haptics from 'expo-haptics';
      import Animated from 'react-native-reanimated';
    `);
    expect(imports.has('SharedValue')).toBe(false);
    expect(imports.has('LaunchVariant')).toBe(false);
    expect(imports.get('variantFor')).toBe('@/lib/launchSequence');
    expect(imports.get('Haptics')).toBe('expo-haptics');
    expect(imports.get('Animated')).toBe('react-native-reanimated');
  });
});

describe('no worklet in this app calls an imported function', () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(join(MOBILE, dir))) {
      if (entry === 'node_modules' || entry === '__tests__' || entry.startsWith('.')) continue;
      const rel = join(dir, entry);
      const full = join(MOBILE, rel);
      if (statSync(full).isDirectory()) walk(rel);
      else if (/\.(ts|tsx)$/.test(entry)) files.push(rel);
    }
  };
  for (const root of ['app', 'components', 'hooks', 'lib', 'context']) walk(root);

  it('scanned a meaningful number of files (guards the guard)', () => {
    // A walk that silently found nothing would make the sweep below pass vacuously.
    expect(files.length).toBeGreaterThan(60);
  });

  it('found at least one real worklet to check', () => {
    const withWorklets = files.filter((f) =>
      /useAnimatedStyle|useDerivedValue|['"]worklet['"]/.test(readFileSync(join(MOBILE, f), 'utf8')),
    );
    expect(withWorklets.length).toBeGreaterThan(0);
  });

  it('has no violations anywhere', () => {
    const problems: string[] = [];
    for (const file of files) {
      for (const v of findWorkletViolations(readFileSync(join(MOBILE, file), 'utf8'))) {
        problems.push(explainViolation(v, file));
      }
    }
    expect(problems, `\n\n${problems.join('\n\n')}\n`).toEqual([]);
  });
});

describe('the launch reveal specifically', () => {
  const src = readFileSync(join(MOBILE, 'components/LaunchReveal.tsx'), 'utf8');

  it('computes the hand-off scale on the JS thread, not in the worklet', () => {
    expect(src).toMatch(/const handoffTo = handoffScale\(\);/);
    const lockup = src.slice(src.indexOf('const lockupStyle = useAnimatedStyle'));
    const body = lockup.slice(0, lockup.indexOf('}));'));
    expect(body).toContain('handoffTo');
    expect(body, 'handoffScale() must not be called inside the worklet').not.toContain(
      'handoffScale()',
    );
  });
});
