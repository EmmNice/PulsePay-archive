/**
 * lib/__tests__/crashReporting.test.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Mobile crashes must be diagnosable, exactly like web crashes.
 *
 * ## The defect this pins
 *
 * `components/ErrorBoundary.tsx` has always accepted an `onError` callback, and
 * `app/_layout.tsx` never passed one. So a caught crash was handled — the fallback screen
 * rendered, the customer could restart — and then the error was dropped. Nothing was sent,
 * nothing was stored, and the fallback displayed no reference.
 *
 * That is worse on mobile than the equivalent web gap. On web you can at least ask a
 * customer to open a console. On a release build of a phone app there is nothing to ask for:
 * a crash nobody can name stays in the shipped binary until the next store release, and the
 * only evidence is a customer saying the app "does nothing" on some screen.
 *
 * ## Why the reference is tested so specifically
 *
 * Because its entire purpose is to be read aloud or typed into a chat. A reference containing
 * `0` and `O`, or `1` and `I`, generates support lookups for codes that were never issued —
 * which is worse than no reference, since it wastes the one piece of evidence the customer
 * managed to give.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  __resetMobileErrorReporterForTests,
  newErrorRef,
  reportClientError,
} from '../clientErrorReport';
import {
  __resetLastErrorRefForTests,
  lastErrorRef,
  reportBoundaryError,
} from '../reportBoundaryError';

const src = (...p: string[]) => readFileSync(join(__dirname, '..', '..', ...p), 'utf8');

beforeEach(() => {
  __resetMobileErrorReporterForTests();
  __resetLastErrorRefForTests();
  vi.restoreAllMocks();
});

describe('the support reference', () => {
  it('uses only characters that cannot be misread aloud', () => {
    /*
     * Matches the web app's alphabet exactly. `0`/`O` and `1`/`I`/`L` are excluded by
     * construction rather than hoped about, because this string is read down a phone line.
     */
    for (let i = 0; i < 200; i++) {
      expect(newErrorRef()).toMatch(/^PP-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/);
    }
  });

  it('is the same format the web app issues, so support needs no per-client rule', () => {
    const webRef = src('..', 'pulsepay-web', 'src', 'lib', 'clientErrorReport.ts');
    const alphabet = /const REF_ALPHABET = "([^"]+)"/.exec(webRef)?.[1];
    expect(alphabet).toBe('ABCDEFGHJKMNPQRSTUVWXYZ23456789');
    expect(newErrorRef().startsWith('PP-')).toBe(true);
  });

  it('is readable by the fallback screen after the boundary reports', () => {
    /*
     * The ordering that makes the screen work: `componentDidCatch` mints the reference, and
     * the fallback's effect reads it back. Before the report there is nothing to show, which
     * is why the fallback renders the box conditionally.
     */
    expect(lastErrorRef()).toBeNull();
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: true })));
    reportBoundaryError(new Error('boom'), 'at Screen');
    expect(lastErrorRef()).toMatch(/^PP-/);
    vi.unstubAllGlobals();
  });

  it('reports the same reference it shows the customer', () => {
    /*
     * If these diverged, the code on the customer's screen would match nothing in our
     * records — which looks identical to no reporting at all from a support desk.
     */
    const fetchMock = vi.fn(() => Promise.resolve({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    reportBoundaryError(new Error('boom'), 'at Screen');

    const body = JSON.parse((fetchMock.mock.calls[0] as any[])[1].body);
    expect(body.ref).toBe(lastErrorRef());
    vi.unstubAllGlobals();
  });
});

describe('the reporter cannot make a crash worse', () => {
  it('never throws, even when fetch is missing', () => {
    /*
     * This runs at the moment the app is already failing, and there is no second boundary
     * above it. A reporter that can throw turns one crash into an unrecoverable one.
     */
    vi.stubGlobal('fetch', () => {
      throw new Error('no network stack');
    });
    expect(() => reportClientError({ error: new Error('x') })).not.toThrow();
    vi.unstubAllGlobals();
  });

  it('survives a thrown value that is not an Error', () => {
    const fetchMock = vi.fn(() => Promise.resolve({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    for (const junk of [null, undefined, 'a string', 42, {}]) {
      expect(() => reportClientError({ error: junk })).not.toThrow();
    }
    vi.unstubAllGlobals();
  });

  it('caps how many reports one session may send', () => {
    /*
     * A render crash repeats as React remounts and throws again. Uncapped, the reporter
     * spends the customer's mobile data and trips the server's rate limit, which then
     * discards the reports that would have been useful.
     */
    const fetchMock = vi.fn(() => Promise.resolve({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    for (let i = 0; i < 40; i++) reportClientError({ error: new Error('loop') });
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(5);
    vi.unstubAllGlobals();
  });

  it('posts to the same endpoint the web app uses', () => {
    const fetchMock = vi.fn(() => Promise.resolve({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    reportClientError({ error: new Error('x') });
    expect(String((fetchMock.mock.calls[0] as any[])[0])).toContain('/api/client-error');
    vi.unstubAllGlobals();
  });

  it('sends no credentials — the server attaches the session itself', () => {
    const reporter = src('lib', 'clientErrorReport.ts');
    expect(reporter).not.toContain('credentials:');
    expect(reporter).not.toMatch(/Authorization/);
  });
});

describe('the boundary is actually wired to the reporter', () => {
  it('passes onError in the root layout', () => {
    /*
     * The whole defect in one assertion. The boundary and the reporter can both be perfect
     * and report nothing if this prop is absent, which is precisely what was shipped.
     */
    const layout = src('app', '_layout.tsx');
    expect(layout).toContain('<ErrorBoundary onError={reportBoundaryError}>');
    expect(layout).toContain("from '@/lib/reportBoundaryError'");
  });

  it('shows the reference on the fallback screen', () => {
    const fallback = src('components', 'ErrorFallback.tsx');
    expect(fallback).toContain('testID="text-error-ref"');
    expect(fallback).toContain('lastErrorRef()');
  });

  it('reads the reference in an effect, not during render', () => {
    /*
     * `componentDidCatch` runs in the commit's layout phase and a passive effect runs after
     * it, so an effect sees the reference and a render-time read races it. A race here shows
     * an empty gap on the first paint — the paint the customer actually reads.
     */
    const fallback = src('components', 'ErrorFallback.tsx');
    expect(fallback).toMatch(/useEffect\(\(\) => \{\s*setSupportRef\(lastErrorRef\(\)\);/);
  });

  it('renders nothing rather than an empty box before a reference exists', () => {
    const fallback = src('components', 'ErrorFallback.tsx');
    expect(fallback).toContain('{supportRef ? (');
  });
});
