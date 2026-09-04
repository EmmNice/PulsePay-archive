/**
 * A launch failure must survive the launches that cannot report it.
 *
 * ## The hole this closes, and what it cost
 *
 * The original mechanism reported a leftover breadcrumb with a fire-and-forget `fetch` and
 * then immediately overwrote the breadcrumb. For a one-off failure on a device that starts
 * fine afterwards, that works.
 *
 * It cannot work for the case that matters most. If the app fails on EVERY launch, the run
 * that would report failure N is run N+1 — which also dies, before an unawaited `fetch`
 * resolves. The report never leaves the device, and the breadcrumb that was the evidence has
 * already been replaced by the run that was supposed to send it. A comprehensively broken
 * build therefore produced **zero** `client_error` rows, and zero rows reads exactly like
 * "the crash happened too early for anything to be recorded".
 *
 * That ambiguity was not hypothetical: an Android launch crash was diagnosed as occurring
 * during JS module evaluation partly because no report had ever arrived. The absence was
 * fully explained by this mechanism and carried no information about depth at all.
 *
 * So a failure is now queued durably and removed only once the server confirms it. The queue
 * outlives the crash, and the first launch that completes drains it — in practice the
 * rollback to the embedded bundle, which is what a person does after a bad update. The stage
 * of every failed launch then lands on the server after the fact, with nobody having to ship
 * another update to find out.
 *
 * ## Why these are behavioural, not source assertions
 *
 * The sibling suite asserts against source text because the shell reaches AsyncStorage and
 * the test runner cannot load a native module. But the import is DYNAMIC, so it can be mocked
 * — and a queue whose entire purpose is to survive failure needs to be tested by actually
 * failing delivery and looking at what is still there. Source assertions cannot show that.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** In-memory AsyncStorage, standing in for the native module. */
const store = new Map<string, string>();
const storageCalls = { setItem: 0, removeItem: 0 };

/**
 * A hook that can hold a write open.
 *
 * Real AsyncStorage crosses the bridge; this map resolves in a microtask. That difference
 * hides ordering bugs — an injected negative control that made the durable enqueue
 * fire-and-forget left the suite green, because with instantaneous storage the write lands
 * before anything can observe that nothing waited for it. A test that can pause a write is
 * the only way to assert the app waits for the one write it must not lose.
 */
const gates: { setItem?: (key: string) => Promise<void> } = {};

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async (k: string) => (store.has(k) ? (store.get(k) as string) : null),
    setItem: async (k: string, v: string) => {
      if (gates.setItem) await gates.setItem(k);
      storageCalls.setItem += 1;
      store.set(k, v);
    },
    removeItem: async (k: string) => {
      storageCalls.removeItem += 1;
      store.delete(k);
    },
  },
}));

import {
  __LAUNCH_DIAGNOSTIC_KEYS as KEYS,
  __currentBreadcrumbForTests,
  __flushPendingFailuresForTests,
  __resetLaunchDiagnosticsForTests,
  beginLaunchDiagnostics,
  completeLaunchDiagnostics,
  recordLaunchStage,
} from '../launchDiagnostics';
import {
  MAX_PENDING_LAUNCH_FAILURES,
  type LaunchBreadcrumb,
  parsePendingFailures,
} from '../launchDiagnosticsLogic';

/**
 * Attempts and deliveries are tracked separately, and the distinction matters.
 *
 * Trying to send is correct behaviour on every launch — the app cannot know the network is
 * down until it tries. What must not happen is an entry leaving the queue without the server
 * having taken it. So assertions about "nothing reached the server" are made against
 * `delivered`; `attempts` exists to show the app did try.
 */
let attempts: Array<Record<string, unknown>>;
let delivered: Array<Record<string, unknown>>;
let respond: () => Promise<{ status: number }>;

const online = () => Promise.resolve({ status: 204 });
const offline = () => Promise.reject(new Error('Network request failed'));
const serverBroken = () => Promise.resolve({ status: 503 });
const serverRejects = () => Promise.resolve({ status: 400 });

beforeEach(() => {
  store.clear();
  storageCalls.setItem = 0;
  storageCalls.removeItem = 0;
  attempts = [];
  delivered = [];
  respond = online;
  gates.setItem = undefined;
  __resetLaunchDiagnosticsForTests();
  vi.stubGlobal('fetch', async (_url: string, init?: { body?: string }) => {
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(String(init?.body ?? '{}'));
    } catch {
      /* An unparseable body is still an attempt. */
    }
    attempts.push(body);
    const res = await respond(); // may reject, which is the offline case
    if (res.status < 500) delivered.push(body);
    return res;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** What is sitting in the durable queue right now. */
const queued = (): LaunchBreadcrumb[] => {
  const raw = store.get(KEYS.pending);
  return raw ? parsePendingFailures(JSON.parse(raw)) : [];
};

/** Seed the breadcrumb a dead launch would have left behind. */
const leaveBreadcrumbFrom = (stage: string, over: Partial<LaunchBreadcrumb> = {}) => {
  store.set(
    KEYS.breadcrumb,
    JSON.stringify({ stage, at: 1_000, consecutiveFailures: 0, ...over }),
  );
};

/**
 * One launch that dies: it starts diagnostics, gets as far as `stage`, and never completes.
 *
 * `beginLaunchDiagnostics` is awaited because a test has to observe the enqueue; the app
 * `void`s it. Delivery is fired inside it and awaited separately via the flush seam, which is
 * what a launch that survived long enough would have done.
 */
const launchAndDie = async (stage?: string) => {
  __resetLaunchDiagnosticsForTests();
  await beginLaunchDiagnostics();
  if (stage) recordLaunchStage(stage as never);
  /*
   * Join the drain that `beginLaunchDiagnostics` fired and did not await. The app leaves it
   * in flight on purpose — nothing on screen should wait on it — but a test that does the
   * same is asserting against whichever attempts happened to have finished, which is a
   * flake. `flushPendingFailures` returns the shared in-flight promise, so this waits for
   * that same drain rather than starting another.
   */
  await __flushPendingFailuresForTests();
  // Nothing else: no `completeLaunchDiagnostics`, so the breadcrumb is left behind.
};

describe('a failed launch is queued before anything is sent', () => {
  it('queues the previous launch instead of relying on the request going out', async () => {
    leaveBreadcrumbFrom('pinning_started');
    respond = offline;

    await launchAndDie();

    expect(queued()).toHaveLength(1);
    expect(queued()[0].stage).toBe('pinning_started');
  });

  it('queues it even when the network is completely unavailable', async () => {
    /*
     * The original failure mode. Offline, or dead before the request resolved, meant the
     * report was lost AND the breadcrumb was overwritten — the evidence destroyed by the run
     * that was supposed to preserve it.
     */
    leaveBreadcrumbFrom('fonts_ready');
    respond = offline;

    await launchAndDie();
    await __flushPendingFailuresForTests();

    expect(queued().map((q) => q.stage)).toEqual(['fonts_ready']);
  });

  it('does not queue a launch that reached the first screen', () => {
    // That launch succeeded; its cleanup just did not finish. Queueing it would bury real
    // failures under noise from ordinary use.
    leaveBreadcrumbFrom('first_screen');
    return launchAndDie().then(() => expect(queued()).toHaveLength(0));
  });

  it('does not queue anything when there was no previous breadcrumb', async () => {
    await launchAndDie();
    expect(queued()).toHaveLength(0);
    expect(attempts).toHaveLength(0);
  });

  it('does not finish starting up until the failure is durably written', async () => {
    /*
     * The enqueue is awaited, and this asserts it.
     *
     * `beginLaunchDiagnostics` overwrites the breadcrumb the moment it resolves. If the
     * durable write were fire-and-forget, a process that died in that window would lose the
     * only copy of the evidence — which is the exact class of failure this queue exists for,
     * on a device that is crashing every launch.
     *
     * Real AsyncStorage crosses the bridge; the mock resolves in a microtask, so this holds
     * the pending write open to make the ordering observable. Without the gate an injected
     * `void enqueuePendingFailure(...)` left the whole suite green.
     */
    leaveBreadcrumbFrom('pinning_started');
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    gates.setItem = async (key) => {
      if (key === KEYS.pending) await held;
    };

    let finished = false;
    const begun = beginLaunchDiagnostics().then(() => {
      finished = true;
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(finished, 'startup completed before the failure was durably queued').toBe(false);

    release();
    await begun;
    expect(finished).toBe(true);
    expect(queued()).toHaveLength(1);
  });
});

describe('the queue drains only when the server has actually taken the report', () => {
  it('removes an entry the server accepted', async () => {
    leaveBreadcrumbFrom('pinning_started');
    await launchAndDie();
    await __flushPendingFailuresForTests();

    expect(delivered).toHaveLength(1);
    expect(delivered[0].kind).toBe('launch_failed');
    expect(queued()).toHaveLength(0);
    expect(store.has(KEYS.pending)).toBe(false);
  });

  it('keeps an entry when the server is broken (5xx)', async () => {
    /*
     * A 5xx is our problem, not the report's. Dropping it would lose the only record of a
     * launch failure because the backend happened to be mid-deploy.
     */
    leaveBreadcrumbFrom('integrity_checked');
    respond = serverBroken;

    await launchAndDie();
    await __flushPendingFailuresForTests();

    expect(queued()).toHaveLength(1);
  });

  it('drops an entry the server refused (4xx), rather than retrying forever', async () => {
    /*
     * The report reached the server and was declined. Retrying an unacceptable body on every
     * launch would mean a permanently stuck queue, and a stuck queue blocks the failures
     * behind it — the opposite of the point.
     */
    leaveBreadcrumbFrom('integrity_checked');
    respond = serverRejects;

    await launchAndDie();
    await __flushPendingFailuresForTests();

    expect(queued()).toHaveLength(0);
  });

  it('leaves storage untouched when nothing got through', async () => {
    /*
     * A rewrite that changes nothing is a pointless write on the launch path, and a partial
     * write is a way to lose the queue. Neither is acceptable here.
     */
    leaveBreadcrumbFrom('pinning_started');
    respond = offline;
    await launchAndDie();

    const before = storageCalls.setItem;
    await __flushPendingFailuresForTests();

    expect(queued()).toHaveLength(1);
    expect(storageCalls.setItem).toBe(before);
    expect(storageCalls.removeItem).toBe(0);
  });
});

describe('an app that crashes on every launch still reports, once one launch survives', () => {
  it('accumulates a failure per crashing launch and delivers them all on recovery', async () => {
    /*
     * THE CASE THE WHOLE FILE IS FOR.
     *
     * Three launches die with no network reachable in time — the shape of a bricked OTA. Then
     * the owner rolls back to the embedded bundle and the app starts properly. Every failure
     * is delivered at that point, with its stage, having been unreportable until then.
     */
    respond = offline;

    leaveBreadcrumbFrom('js_loaded');
    await launchAndDie('js_loaded');

    leaveBreadcrumbFrom('fonts_ready');
    await launchAndDie('fonts_ready');

    leaveBreadcrumbFrom('pinning_started');
    await launchAndDie('pinning_started');

    expect(queued().map((q) => q.stage)).toEqual([
      'js_loaded',
      'fonts_ready',
      'pinning_started',
    ]);
    // Attempted on every launch, delivered on none of them — so nothing was lost.
    expect(attempts.length).toBeGreaterThan(0);
    expect(delivered).toHaveLength(0);

    // The rollback: this launch works.
    respond = online;
    leaveBreadcrumbFrom('pinning_started');
    __resetLaunchDiagnosticsForTests();
    await beginLaunchDiagnostics();
    await __flushPendingFailuresForTests();
    completeLaunchDiagnostics();

    const stages = delivered.map((p) => String(p.route));
    expect(stages).toContain('launch:js_loaded');
    expect(stages).toContain('launch:fonts_ready');
    expect(stages).toContain('launch:pinning_started');
    expect(queued()).toHaveLength(0);
  });

  it('caps the queue and keeps the OLDEST failures', async () => {
    /*
     * Oldest, not newest — the opposite of most bounded buffers, and deliberate. Once a device
     * fails every launch, failure six is a copy of failure five; failure one is the only
     * record of what the app was doing when it first broke.
     */
    respond = offline;
    for (let i = 0; i < MAX_PENDING_LAUNCH_FAILURES + 3; i++) {
      leaveBreadcrumbFrom('pinning_started', { at: 1_000 + i });
      await launchAndDie();
    }

    const ats = queued().map((q) => q.at);
    expect(ats).toHaveLength(MAX_PENDING_LAUNCH_FAILURES);
    expect(ats).toEqual([1_000, 1_001, 1_002, 1_003, 1_004]);
  });

  it('carries the consecutive-failure count into the report', async () => {
    leaveBreadcrumbFrom('pinning_started', { consecutiveFailures: 4 });
    await launchAndDie();
    await __flushPendingFailuresForTests();

    expect(String(delivered[0].message)).toContain('5 consecutive failed launches');
  });

  it('survives a corrupt entry without discarding the rest of the queue', async () => {
    respond = offline;
    leaveBreadcrumbFrom('pinning_started');
    await launchAndDie();

    // Something wrote nonsense alongside the good entry.
    const good = queued()[0];
    store.set(KEYS.pending, JSON.stringify([{ stage: 'not_a_stage' }, good, null]));

    respond = online;
    await __flushPendingFailuresForTests();

    expect(delivered).toHaveLength(1);
    expect(delivered[0].route).toBe('launch:pinning_started');
  });
});

describe('the recorded stage is the furthest one reached', () => {
  it('does not regress when begin resolves after a later stage was recorded', async () => {
    /*
     * THE BUG THAT MISLED A DIAGNOSIS.
     *
     * `beginLaunchDiagnostics` awaits a storage read. `recordLaunchStage` does not await
     * anything, and both `fonts_ready` (the font effect) and `pinning_started` (the integrity
     * gate's mount effect) can land during that await. The old code then assigned
     * `stage: 'js_loaded'` unconditionally and persisted it — so a launch that died at the
     * integrity gate was recorded, and would have been reported, as having stopped before
     * React rendered anything.
     *
     * A stage that under-reports progress is worse than no stage: it points the next
     * investigation at module evaluation for a crash that happened well after it.
     */
    __resetLaunchDiagnosticsForTests();
    const begun = beginLaunchDiagnostics(); // not awaited yet — mid-storage-read
    recordLaunchStage('fonts_ready');
    recordLaunchStage('pinning_started');
    await begun;

    expect(__currentBreadcrumbForTests()?.stage).toBe('pinning_started');
  });

  it('still applies the fresh failure count while preserving the stage', async () => {
    // The count is the one thing only `beginLaunchDiagnostics` knows, having just read the
    // previous breadcrumb. Preserving the stage must not cost us the count.
    leaveBreadcrumbFrom('pinning_started', { consecutiveFailures: 2 });
    __resetLaunchDiagnosticsForTests();
    const begun = beginLaunchDiagnostics();
    recordLaunchStage('integrity_checked');
    await begun;

    const now = __currentBreadcrumbForTests();
    expect(now?.stage).toBe('integrity_checked');
    expect(now?.consecutiveFailures).toBe(3);
  });

  it('ignores an out-of-order record for an earlier stage', async () => {
    __resetLaunchDiagnosticsForTests();
    await beginLaunchDiagnostics();
    recordLaunchStage('integrity_checked');
    recordLaunchStage('fonts_ready');

    expect(__currentBreadcrumbForTests()?.stage).toBe('integrity_checked');
  });

  it('keeps the timestamp of the stage it kept, not of the ignored write', async () => {
    /*
     * `at` means "when the recorded stage was reached". Refreshing it on an ignored,
     * out-of-order write would date the further stage to the moment of an earlier one and
     * make "stopped at X, Ns ago" wrong.
     */
    __resetLaunchDiagnosticsForTests();
    await beginLaunchDiagnostics();
    recordLaunchStage('integrity_checked');
    const atAfterProgress = __currentBreadcrumbForTests()?.at;

    await new Promise((r) => setTimeout(r, 5));
    recordLaunchStage('js_loaded');

    expect(__currentBreadcrumbForTests()?.at).toBe(atAfterProgress);
  });

  it('advances normally through the real stage order', async () => {
    // The guard must not block ordinary forward progress, which is the common case.
    __resetLaunchDiagnosticsForTests();
    await beginLaunchDiagnostics();
    for (const stage of ['fonts_ready', 'pinning_started', 'pinning_settled', 'integrity_checked'] as const) {
      recordLaunchStage(stage);
      expect(__currentBreadcrumbForTests()?.stage).toBe(stage);
    }
  });
});

describe('a successful launch leaves nothing behind', () => {
  it('clears the breadcrumb so the next launch has nothing to report', async () => {
    __resetLaunchDiagnosticsForTests();
    await beginLaunchDiagnostics();
    recordLaunchStage('integrity_checked');
    completeLaunchDiagnostics();

    // In-memory copy cleared synchronously and unconditionally, so this process cannot
    // believe it is still mid-launch even if the delete fails.
    expect(__currentBreadcrumbForTests()).toBeNull();
    await new Promise((r) => setTimeout(r, 0));
    expect(store.has(KEYS.breadcrumb)).toBe(false);
  });

  it('does not clear the undelivered queue', async () => {
    /*
     * A successful launch says nothing about whether earlier failures were reported. Clearing
     * the queue here would discard exactly the evidence this whole mechanism exists to keep —
     * the recovery launch is the one that finally has a working network.
     */
    respond = offline;
    leaveBreadcrumbFrom('pinning_started');
    await launchAndDie();
    expect(queued()).toHaveLength(1);

    completeLaunchDiagnostics();
    await new Promise((r) => setTimeout(r, 0));

    expect(queued()).toHaveLength(1);
  });
});
