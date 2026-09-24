import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const store = new Map<string, string>();
const storageCalls = { setItem: 0, removeItem: 0 };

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
    }
    attempts.push(body);
    const res = await respond();
    if (res.status < 500) delivered.push(body);
    return res;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const queued = (): LaunchBreadcrumb[] => {
  const raw = store.get(KEYS.pending);
  return raw ? parsePendingFailures(JSON.parse(raw)) : [];
};

const leaveBreadcrumbFrom = (stage: string, over: Partial<LaunchBreadcrumb> = {}) => {
  store.set(
    KEYS.breadcrumb,
    JSON.stringify({ stage, at: 1_000, consecutiveFailures: 0, ...over }),
  );
};

const launchAndDie = async (stage?: string) => {
  __resetLaunchDiagnosticsForTests();
  await beginLaunchDiagnostics();
  if (stage) recordLaunchStage(stage as never);
  await __flushPendingFailuresForTests();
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
    leaveBreadcrumbFrom('fonts_ready');
    respond = offline;

    await launchAndDie();
    await __flushPendingFailuresForTests();

    expect(queued().map((q) => q.stage)).toEqual(['fonts_ready']);
  });

  it('does not queue a launch that reached the first screen', () => {
    leaveBreadcrumbFrom('first_screen');
    return launchAndDie().then(() => expect(queued()).toHaveLength(0));
  });

  it('does not queue anything when there was no previous breadcrumb', async () => {
    await launchAndDie();
    expect(queued()).toHaveLength(0);
    expect(attempts).toHaveLength(0);
  });

  it('does not finish starting up until the failure is durably written', async () => {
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
    leaveBreadcrumbFrom('integrity_checked');
    respond = serverBroken;

    await launchAndDie();
    await __flushPendingFailuresForTests();

    expect(queued()).toHaveLength(1);
  });

  it('drops an entry the server refused (4xx), rather than retrying forever', async () => {
    leaveBreadcrumbFrom('integrity_checked');
    respond = serverRejects;

    await launchAndDie();
    await __flushPendingFailuresForTests();

    expect(queued()).toHaveLength(0);
  });

  it('leaves storage untouched when nothing got through', async () => {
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
    expect(attempts.length).toBeGreaterThan(0);
    expect(delivered).toHaveLength(0);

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
    __resetLaunchDiagnosticsForTests();
    const begun = beginLaunchDiagnostics();
    recordLaunchStage('fonts_ready');
    recordLaunchStage('pinning_started');
    await begun;

    expect(__currentBreadcrumbForTests()?.stage).toBe('pinning_started');
  });

  it('still applies the fresh failure count while preserving the stage', async () => {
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
    __resetLaunchDiagnosticsForTests();
    await beginLaunchDiagnostics();
    recordLaunchStage('integrity_checked');
    const atAfterProgress = __currentBreadcrumbForTests()?.at;

    await new Promise((r) => setTimeout(r, 5));
    recordLaunchStage('js_loaded');

    expect(__currentBreadcrumbForTests()?.at).toBe(atAfterProgress);
  });

  it('advances normally through the real stage order', async () => {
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

    expect(__currentBreadcrumbForTests()).toBeNull();
    await new Promise((r) => setTimeout(r, 0));
    expect(store.has(KEYS.breadcrumb)).toBe(false);
  });

  it('does not clear the undelivered queue', async () => {
    respond = offline;
    leaveBreadcrumbFrom('pinning_started');
    await launchAndDie();
    expect(queued()).toHaveLength(1);

    completeLaunchDiagnostics();
    await new Promise((r) => setTimeout(r, 0));

    expect(queued()).toHaveLength(1);
  });
});
