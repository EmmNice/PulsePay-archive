import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  LAUNCH_STAGES,
  type LaunchBreadcrumb,
  describeFailedLaunch,
  failureCountForNewLaunch,
  nextBreadcrumb,
  parseBreadcrumb,
  shouldReportFailure,
  stageIndex,
} from '../launchDiagnosticsLogic';

const read = (rel: string) => readFileSync(join(__dirname, '..', '..', rel), 'utf8');
const codeOnly = (t: string) =>
  t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

const crumb = (over: Partial<LaunchBreadcrumb> = {}): LaunchBreadcrumb => ({
  stage: 'pinning_started',
  at: 1_000,
  consecutiveFailures: 0,
  ...over,
});

describe('launch stages', () => {
  it('are ordered from bundle evaluation to a committed screen', () => {
    expect(LAUNCH_STAGES[0]).toBe('js_loaded');
    expect(LAUNCH_STAGES[LAUNCH_STAGES.length - 1]).toBe('first_screen');
  });

  it('separate entering the pinning call from leaving it', () => {
    expect(stageIndex('pinning_started')).toBeLessThan(stageIndex('pinning_settled'));
    expect(stageIndex('pinning_settled')).toBeLessThan(stageIndex('integrity_checked'));
  });

  it('report -1 for an unrecognised stage rather than throwing', () => {
    expect(stageIndex('not_a_stage')).toBe(-1);
  });
});

describe('deciding whether the previous launch failed', () => {
  it('does not report when there is no breadcrumb', () => {
    expect(shouldReportFailure(null)).toBe(false);
  });

  it('reports a launch that stopped before the first screen', () => {
    for (const stage of LAUNCH_STAGES.filter((s) => s !== 'first_screen')) {
      expect(shouldReportFailure(crumb({ stage })), stage).toBe(true);
    }
  });

  it('does NOT report a launch that reached the first screen', () => {
    expect(shouldReportFailure(crumb({ stage: 'first_screen' }))).toBe(false);
  });
});

describe('the consecutive-failure count', () => {
  it('is zero after a launch that succeeded', () => {
    expect(failureCountForNewLaunch(crumb({ stage: 'first_screen' }))).toBe(0);
  });

  it('is zero on a first ever launch', () => {
    expect(failureCountForNewLaunch(null)).toBe(0);
  });

  it('increments once per failed launch', () => {
    expect(failureCountForNewLaunch(crumb({ consecutiveFailures: 0 }))).toBe(1);
    expect(failureCountForNewLaunch(crumb({ consecutiveFailures: 3 }))).toBe(4);
  });

  it('is carried through the stages of one launch, not incremented per stage', () => {
    let current: LaunchBreadcrumb | null = {
      stage: 'js_loaded',
      at: 0,
      consecutiveFailures: 2,
    };
    for (const stage of ['fonts_ready', 'pinning_started', 'pinning_settled'] as const) {
      current = nextBreadcrumb(current, stage, 5_000);
      expect(current.consecutiveFailures).toBe(2);
    }
    expect(current!.stage).toBe('pinning_settled');
  });
});

describe('parsing a stored breadcrumb', () => {
  it('accepts a well-formed one', () => {
    expect(
      parseBreadcrumb({ stage: 'pinning_started', at: 42, consecutiveFailures: 1 }),
    ).toEqual({ stage: 'pinning_started', at: 42, consecutiveFailures: 1 });
  });

  it('rejects an unknown stage rather than inventing one', () => {
    expect(parseBreadcrumb({ stage: 'whatever', at: 1, consecutiveFailures: 0 })).toBeNull();
  });

  it('rejects values that are not objects', () => {
    for (const bad of [null, undefined, 'x', 7, []]) {
      expect(parseBreadcrumb(bad)).toBeNull();
    }
  });

  it('tolerates a missing or nonsense timestamp and failure count', () => {
    const parsed = parseBreadcrumb({ stage: 'js_loaded', at: 'soon', consecutiveFailures: -4 });
    expect(parsed).toEqual({ stage: 'js_loaded', at: 0, consecutiveFailures: 0 });
  });
});

describe('the message an operator reads', () => {
  it('names the stage', () => {
    const msg = describeFailedLaunch(crumb({ stage: 'pinning_started' }), 1_000);
    expect(msg).toContain('pinning_started');
  });

  it('says plainly that there is no stack, because there was no exception', () => {
    const msg = describeFailedLaunch(crumb(), 1_000);
    expect(msg).toMatch(/no stack trace/i);
    expect(msg).toMatch(/no exception was caught/i);
  });

  it('mentions repetition only when it is repeating', () => {
    expect(describeFailedLaunch(crumb({ consecutiveFailures: 0 }), 1_000)).not.toMatch(
      /consecutive/,
    );
    expect(describeFailedLaunch(crumb({ consecutiveFailures: 2 }), 1_000)).toContain(
      '3 consecutive failed launches',
    );
  });

  it('describes how long ago in units a human reads', () => {
    expect(describeFailedLaunch(crumb({ at: 1_000 }), 6_000)).toContain('5s ago');
    expect(describeFailedLaunch(crumb({ at: 1_000 }), 121_000)).toContain('2m ago');
    expect(describeFailedLaunch(crumb({ at: 1_000 }), 7_201_000)).toContain('2h ago');
  });

  it('says "unknown time" rather than computing from a missing timestamp', () => {
    expect(describeFailedLaunch(crumb({ at: 0 }), 0)).toContain('unknown time');
  });
});

describe('the storage shell is wired safely', () => {
  const src = codeOnly(read('lib/launchDiagnostics.ts'));

  it('imports AsyncStorage dynamically, so it does not break the test runner or the bundle', () => {
    expect(src).toMatch(/import\(\s*'@react-native-async-storage\/async-storage'\s*\)/);
    expect(src).not.toMatch(/^import .*async-storage/m);
  });

  it('reports under its own kind, not as a render crash', () => {
    expect(src).toContain("kind: 'launch_failed'");
  });

  it('never lets a diagnostic failure escape into the launch it is observing', () => {
    for (const fn of [
      'export async function beginLaunchDiagnostics',
      'export function recordLaunchStage',
      'export function completeLaunchDiagnostics',
    ]) {
      const start = src.indexOf(fn);
      expect(start, `${fn} not found`).toBeGreaterThan(-1);
      const body = src.slice(start, start + 700);
      expect(body, `${fn} must catch its own errors`).toMatch(/catch\s*(\(\w+\))?\s*\{/);
    }
  });

  it('clears the in-memory breadcrumb before the async delete, so a failed delete cannot strand it', () => {
    const fn = src.slice(src.indexOf('export function completeLaunchDiagnostics'));
    expect(fn.indexOf('current = null')).toBeLessThan(fn.indexOf('removeItem'));
  });
});

describe('the launch path records the stages', () => {
  it('marks both sides of the pinning call in the integrity gate', () => {
    const gate = codeOnly(read('components/DeviceIntegrityGate.tsx'));
    const started = gate.indexOf("recordLaunchStageDurable('pinning_started')");
    const pin = gate.indexOf('initializeAppTransportSecurity()');
    const settled = gate.indexOf("recordLaunchStageDurable('pinning_settled')");
    const checked = gate.indexOf("recordLaunchStageDurable('integrity_checked')");
    expect(started).toBeGreaterThan(-1);
    expect(started).toBeLessThan(pin);
    expect(pin).toBeLessThan(settled);
    expect(settled).toBeLessThan(checked);

    const deviceCheck = gate.indexOf('checkCompromisedDevice()');
    expect(deviceCheck).toBeGreaterThan(settled);
    expect(checked, 'integrity_checked must be recorded after checkCompromisedDevice returns')
      .toBeGreaterThan(deviceCheck);
  });

  it('AWAITS each of those three writes, so the stage cannot lag the crash', () => {
    const gate = codeOnly(read('components/DeviceIntegrityGate.tsx'));
    for (const stage of ['pinning_started', 'pinning_settled', 'integrity_checked']) {
      expect(gate, `${stage} must be awaited in the gate`).toMatch(
        new RegExp(`await recordLaunchStageDurable\\('${stage}'\\)`),
      );
    }
    expect(gate).not.toMatch(/[^e]recordLaunchStage\(/);
  });

  it('the durable recorder actually waits on the write', () => {
    const diag = codeOnly(read('lib/launchDiagnostics.ts'));
    const fn = diag.slice(diag.indexOf('export async function recordLaunchStageDurable'));
    const body = fn.slice(0, fn.indexOf('\n}'));
    expect(body).toMatch(/await store\?\.setItem\(BREADCRUMB_KEY/);
    expect(body, 'must not delegate to the fire-and-forget persist').not.toMatch(/persist\(/);
  });

  it('begins diagnostics above the fonts gate, so a font failure is recorded too', () => {
    const layout = codeOnly(read('app/_layout.tsx'));
    expect(layout.indexOf('beginLaunchDiagnostics')).toBeLessThan(
      layout.indexOf('if (!fontsLoaded && !fontError) return null'),
    );
  });

  it('completes launch from a sibling of AppLockGate, not from inside it', () => {
    const layout = codeOnly(read('app/_layout.tsx'));
    expect(layout).toContain('<LaunchDiagnosticsComplete />');
    const lockClose = layout.indexOf('</AppLockGate>');
    expect(lockClose).toBeLessThan(layout.indexOf('<LaunchDiagnosticsComplete />'));
  });
});
