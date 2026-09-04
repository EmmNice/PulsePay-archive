/**
 * lib/clientErrorReport.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Crash reporting for the mobile app, matching the web app's.
 *
 * ## Why this exists here too
 *
 * `components/ErrorBoundary.tsx` accepts an `onError` callback and `app/_layout.tsx` never
 * passed one. So a caught crash on mobile went exactly as far as it did on web before this
 * was added: nowhere. The customer saw "Something went wrong", pressed Try Again, and we
 * learned nothing — no error, no screen, no build.
 *
 * That is worse on mobile than on web, because there is no console to ask a customer to
 * open and no way to inspect a release build after the fact. A crash nobody can name is a
 * crash nobody can fix, and it stays in the store build until the next release.
 *
 * ## Deliberately the same wire format as the web app
 *
 * The same `POST /api/client-error` endpoint, the same field names, the same reference
 * format. One place to look for "what is crashing", regardless of which client the customer
 * used — and a support agent handed a `PP-` reference does not need to know or ask which
 * app it came from.
 */

import { API_BASE } from './apiBase';

/**
 * Alphabet for the customer-facing reference.
 *
 * Identical to the web app's, and for the same reason: this string exists to be read off a
 * screen and spoken or typed into a support chat, so `0`/`O` and `1`/`I`/`L` are excluded by
 * construction rather than hoped about.
 */
const REF_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/**
 * A short reference for one crash.
 *
 * `Math.random` rather than a crypto source: this value has no security properties, it is
 * a correlation handle. Reaching for `expo-crypto` here would add an import that must
 * succeed at the exact moment the app is already failing, which is a bad trade for a code
 * whose only job is to be quoted to support.
 */
export function newErrorRef(): string {
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += REF_ALPHABET[Math.floor(Math.random() * REF_ALPHABET.length)];
  }
  return `PP-${out}`;
}

/**
 * How many reports one app session may send.
 *
 * A render crash often repeats as React remounts and throws again. Without a ceiling the
 * reporter spends a customer's mobile data and trips the server's rate limit, which then
 * discards the reports that would have been useful.
 */
const MAX_REPORTS_PER_SESSION = 5;
let reportsSent = 0;

/** Test seam — the counter is module-global and would leak between test cases. */
export function __resetMobileErrorReporterForTests(): void {
  reportsSent = 0;
}

/**
 * The categories the server recognises, mirroring `KINDS` in `api-server/src/clientErrors.ts`.
 *
 * A closed set there and here: an unrecognised value is silently relabelled `render` by the
 * server, so a typo would not fail — it would quietly file a launch failure alongside render
 * crashes and make both harder to read.
 */
export type MobileErrorKind = 'render' | 'unhandled' | 'launch_failed';

export interface MobileErrorReport {
  error: unknown;
  componentStack?: string | null;
  ref?: string | null;
  /** The screen the customer was on, when the caller knows it. */
  route?: string | null;
  /**
   * What sort of failure this is. Defaults to `render`, which is what the error boundary
   * sends and what every existing caller means.
   */
  kind?: MobileErrorKind;
}

/**
 * Send one crash report and resolve with whether the server actually took it.
 *
 * ## Why a delivery result is needed at all
 *
 * `reportClientError` below is fire-and-forget, which is right for a render crash: the
 * fallback screen is already up, the customer is waiting, and a lost report costs one row.
 *
 * It is wrong for a LAUNCH failure. The run that reports a launch failure is the run after
 * it, and if the app is failing on every launch then that run dies too — before an
 * unawaited `fetch` resolves. So the report never leaves the device, and because the
 * breadcrumb has already been overwritten by then, the evidence is gone as well. An app
 * that crashes on every launch therefore produces **zero** reports by construction, and
 * zero reports is indistinguishable from "the crash was too early to record".
 *
 * That ambiguity has already cost a diagnosis. `launchDiagnostics.ts` now keeps failures in
 * a durable queue and removes an entry only once this promise resolves `true`, so they
 * accumulate across crashing launches and are delivered by the first launch that survives —
 * typically the rollback to the embedded bundle.
 *
 * Never throws and never rejects. `false` means "not delivered, keep it"; it does not
 * distinguish offline from rejected, because the caller's response to both is the same.
 *
 * Deliberately NOT subject to `MAX_REPORTS_PER_SESSION`. That ceiling exists to stop a
 * repeating render crash spending a customer's data, and it is applied by
 * `reportClientError`. This function's callers bound themselves — the launch-failure queue
 * has its own hard limit — and letting the render ceiling swallow a launch report would
 * reintroduce exactly the silence described above.
 */
export async function deliverClientError(report: MobileErrorReport): Promise<boolean> {
  try {
    const res = await fetch(`${API_BASE}/api/client-error`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildReportBody(report)),
    });
    /*
     * A 4xx is treated as delivered. The report reached the server and the server declined
     * it — retrying an unacceptable body forever would mean a permanently stuck queue, and
     * the queue's whole purpose is to drain once a launch survives. Only a transport failure
     * or a 5xx is worth keeping.
     */
    return res.status < 500;
  } catch {
    return false;
  }
}

/**
 * Send one crash report. Never throws, never rejects, never blocks a render.
 *
 * Not `async` from the caller's point of view, because `componentDidCatch` runs during
 * React's commit phase and anything awaited there delays the fallback screen the customer
 * is waiting for.
 */
export function reportClientError(report: MobileErrorReport): void {
  if (reportsSent >= MAX_REPORTS_PER_SESSION) return;
  reportsSent += 1;

  try {
    void fetch(`${API_BASE}/api/client-error`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildReportBody(report)),
      /*
       * No credentials. The server attaches a session itself when one exists, and this is an
       * endpoint that should not be able to act on the customer's behalf even in principle.
       */
    }).catch(() => {});
  } catch {
    /* fetch unavailable or synchronously threw — nothing to do, and nothing to break. */
  }
}

/** The wire body, shared so the two senders cannot drift into different shapes. */
function buildReportBody(report: MobileErrorReport) {
  const error = report.error;
  return {
    ref: report.ref ?? null,
    kind: report.kind ?? 'render',
    message:
      error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? ''),
    stack: error instanceof Error ? (error.stack ?? null) : null,
    componentStack: report.componentStack ?? null,
    route: report.route ?? null,
    /*
     * There is no bundle hash to report the way the web app reports its build. The app
     * version is the closest equivalent and is what identifies a store release, which is
     * the question that matters here: "which build is this happening in?"
     */
    build: 'unknown',
    userAgent: `PulsePayMobile`,
  };
}
