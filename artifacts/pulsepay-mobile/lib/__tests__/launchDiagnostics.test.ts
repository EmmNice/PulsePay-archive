/**
 * Launch diagnostics — reporting a launch that died before it could report itself.
 *
 * ## Why this mechanism exists
 *
 * A build was shipped that crashed on launch, and the server had nothing: zero
 * `client_error` rows from it. That is not a gap in the reporting, it is the shape of the
 * problem. The error boundary can only see exceptions thrown inside React, and none of the
 * ways a mobile app fails to START do that:
 *
 *   - a native module that faults kills the process, taking the JS context with it;
 *   - a native promise that never settles throws nothing at all;
 *   - a certificate-pinning misconfiguration breaks the very HTTPS request a report
 *     travels on, so the failure cannot describe itself.
 *
 * So the report is sent by the NEXT launch, which is the only run still alive to send it: a
 * breadcrumb is written as launch progresses and cleared once the app is running, and one
 * still present at the next start means the previous start died at the stage it names.
 *
 * The logic is tested here rather than the storage shell, for the reason recorded throughout
 * this suite: `lib/launchDiagnostics.ts` reaches AsyncStorage and the test transform cannot
 * load a native module. `launchDiagnosticsLogic.ts` is pure and holds every decision.
 */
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
    /*
     * The whole point of the breadcrumb. A leftover `pinning_started` means the native call
     * was entered and never returned; `pinning_settled` exonerates it and leaves the
     * root-detection call as the remaining suspect. One combined stage would not
     * distinguish the two, and those are the two most likely causes.
     */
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
    /*
     * That launch succeeded and its cleanup did not finish — killed a moment later, or the
     * delete lost a race with a background transition. Reporting those would bury the real
     * failures under noise from ordinary use.
     */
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
    /*
     * The count belongs to the RUN. Recomputing it per stage would count a single failed
     * launch once for every stage the next launch happens to reach, and turn "failed twice"
     * into "failed six times" purely by getting further.
     */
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
    // A fabricated stage name in front of an operator is worse than no report.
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
    /*
     * A `launch_failed` report is not a truncated `render` report. Whoever reads it should
     * not go looking for a stack trace that was never going to exist.
     */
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
    // `at: 0` is the missing-timestamp sentinel, so these use a real one.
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
    /*
     * This runs on the launch path. A diagnostic that can break the thing it is diagnosing
     * is worse than no diagnostic, so every entry point swallows its own errors.
     */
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

    /*
     * And `integrity_checked` must come AFTER the call it brackets.
     *
     * Ordering the three stages relative to each other is not enough: recording
     * `integrity_checked` BEFORE `checkCompromisedDevice()` would still satisfy that, while
     * labelling a crash INSIDE the root check as the check having completed — sending the next
     * investigation past the very call that killed the process. Found by an injected control.
     */
    const deviceCheck = gate.indexOf('checkCompromisedDevice()');
    expect(deviceCheck).toBeGreaterThan(settled);
    expect(checked, 'integrity_checked must be recorded after checkCompromisedDevice returns')
      .toBeGreaterThan(deviceCheck);
  });

  it('AWAITS each of those three writes, so the stage cannot lag the crash', () => {
    /*
     * The reason this matters, from a real report. A field crash recorded
     * `stopped at stage "pinning_started"`, which read literally means the pinning call was
     * entered and never returned. Pinning is DISABLED in this build — `EXPO_PUBLIC_SSL_PINNING`
     * is unset, verified against the EAS environment — so that call returns on its first line and
     * cannot hang. The two facts contradicted each other.
     *
     * The stage was stale. `recordLaunchStage` persists fire-and-forget, so `pinning_settled` and
     * `integrity_checked` were very likely reached with their writes still queued when the process
     * died. The furthest DURABLE stage was behind the furthest REACHED stage, and the report
     * therefore accused the wrong call.
     *
     * Inside this effect the breadcrumb exists solely to identify which of two native calls killed
     * the process, and a stage that can lag cannot do that. Elsewhere fire-and-forget is still
     * correct — no frame should wait on a diagnostic — so this is asserted HERE and nowhere else.
     */
    const gate = codeOnly(read('components/DeviceIntegrityGate.tsx'));
    for (const stage of ['pinning_started', 'pinning_settled', 'integrity_checked']) {
      expect(gate, `${stage} must be awaited in the gate`).toMatch(
        new RegExp(`await recordLaunchStageDurable\\('${stage}'\\)`),
      );
    }
    // And the fire-and-forget variant must not be used here at all, or one stage silently lags.
    expect(gate).not.toMatch(/[^e]recordLaunchStage\(/);
  });

  it('the durable recorder actually waits on the write', () => {
    // A "durable" recorder that called the same fire-and-forget persist would be a rename, not a
    // fix — and would read as solved while the stage still lagged.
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
    /*
     * Inside, it would only mount once the lock was satisfied — so a customer who opened the
     * app and left it sitting on the lock screen would be recorded as a failed launch and
     * reported as one next time.
     */
    const layout = codeOnly(read('app/_layout.tsx'));
    expect(layout).toContain('<LaunchDiagnosticsComplete />');
    const lockClose = layout.indexOf('</AppLockGate>');
    expect(lockClose).toBeLessThan(layout.indexOf('<LaunchDiagnosticsComplete />'));
  });
});
