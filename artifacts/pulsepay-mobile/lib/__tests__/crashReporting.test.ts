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
    expect(lastErrorRef()).toBeNull();
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve({ ok: true })));
    reportBoundaryError(new Error('boom'), 'at Screen');
    expect(lastErrorRef()).toMatch(/^PP-/);
    vi.unstubAllGlobals();
  });

  it('reports the same reference it shows the customer', () => {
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
    const fallback = src('components', 'ErrorFallback.tsx');
    expect(fallback).toMatch(/useEffect\(\(\) => \{\s*setSupportRef\(lastErrorRef\(\)\);/);
  });

  it('renders nothing rather than an empty box before a reference exists', () => {
    const fallback = src('components', 'ErrorFallback.tsx');
    expect(fallback).toContain('{supportRef ? (');
  });
});
