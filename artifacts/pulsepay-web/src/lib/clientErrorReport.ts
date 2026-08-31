/**
 * src/lib/clientErrorReport.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Turning a crashed screen into something we can actually diagnose.
 *
 * ## The problem this solves
 *
 * The error boundary called `console.error` and stopped there. `console` is on the
 * customer's machine, so every crash was reported to nobody — the only signal that ever
 * reached us was somebody saying they had seen a grey screen. No error, no route, no
 * build. A fault reported that way cannot be reproduced, cannot be prioritised, and
 * cannot be confirmed fixed.
 *
 * ## Two separate jobs
 *
 * 1. Give the customer a short reference they can quote to support, generated locally so
 *    it is on screen even when the network is the thing that is broken.
 * 2. Send what we know to the server, best-effort, and never make things worse by doing
 *    so.
 *
 * Point 2 is why nothing here throws or awaits anything the UI depends on. This module
 * runs at the exact moment the application is already failing; code that runs there has
 * to be the least fragile code in the app, not the most.
 */

import { API_BASE } from "./apiBase";

/**
 * The commit this bundle was built from, injected by Vite (see vite.config.ts).
 *
 * Declared rather than imported because `define` substitutes it textually at build time.
 * The `typeof` guard is for the test environment and any other consumer that evaluates
 * this module without the Vite `define` in place — a missing build id must not be the
 * thing that throws inside the crash reporter.
 */
declare const __PULSEPAY_BUILD__: string;
export const BUILD_ID: string =
  typeof __PULSEPAY_BUILD__ === "string" ? __PULSEPAY_BUILD__ : "unknown";

/**
 * Alphabet for the customer-facing reference.
 *
 * No `0`, `O`, `1`, `I` or `L`. The entire purpose of this string is to be read off a
 * screen and typed into a chat window or read down a phone line, so the characters people
 * reliably confuse are simply not in it. Uppercase only, for the same reason.
 */
const REF_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

/**
 * A short reference for one crash.
 *
 * Not a security token and not an identifier we look anything up by — it is a correlation
 * handle, so that "I saw an error" becomes "I saw error PP-K7M2QX" and support can find
 * the matching row. `crypto.getRandomValues` where available purely because it is the
 * better generator; `Math.random` is an acceptable fallback for a value with no security
 * properties, and a reporter that threw because `crypto` was missing would defeat the
 * point of the whole module.
 */
export function newErrorRef(): string {
  const size = 6;
  const out: string[] = [];
  try {
    const buf = new Uint8Array(size);
    crypto.getRandomValues(buf);
    for (let i = 0; i < size; i++) out.push(REF_ALPHABET[buf[i] % REF_ALPHABET.length]);
  } catch {
    for (let i = 0; i < size; i++) {
      out.push(REF_ALPHABET[Math.floor(Math.random() * REF_ALPHABET.length)]);
    }
  }
  return `PP-${out.join("")}`;
}

/**
 * Did this error come from a route chunk that failed to load, rather than from code?
 *
 * ## Why this distinction earns its own function
 *
 * It changes both the diagnosis and the cure. Every route in this app is a
 * `lazy(() => import(...))`, and every deploy publishes new content-hashed filenames. A
 * customer who had the app open across a deploy is holding an `index.html` that points at
 * chunk URLs which no longer exist, so the next route they open 404s, the import rejects,
 * and React surfaces it as a render failure indistinguishable from a genuine bug.
 *
 * There is nothing to fix in the code for that case — the fix is to fetch the new build —
 * so telling the customer "something went wrong" would be both unhelpful and untrue.
 *
 * ## Why the matching is this broad
 *
 * There is no standard error type for a failed dynamic import; each browser engine writes
 * its own message, and Vite adds its own preload wrapper on top. So this matches on the
 * union of the wordings actually emitted by Chromium, Firefox, Safari and Vite. A
 * false positive costs one unnecessary reload; a false negative shows a customer a dead
 * screen that a reload would have fixed. The asymmetry justifies the breadth.
 */
export function isChunkLoadError(error: unknown): boolean {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? "");
  return (
    /Failed to fetch dynamically imported module/i.test(message) ||
    /error loading dynamically imported module/i.test(message) ||
    /Importing a module script failed/i.test(message) ||
    /Unable to preload CSS/i.test(message) ||
    /ChunkLoadError/i.test(message) ||
    /Loading chunk \S+ failed/i.test(message) ||
    /'text\/html' is not a valid JavaScript MIME type/i.test(message)
  );
}

export type ClientErrorKind = "render" | "chunk_load" | "unhandled";

/**
 * How many reports one page load may send.
 *
 * A crash frequently repeats — a component throws, React remounts it, it throws again —
 * and an unhandled-rejection listener can fire in a tight loop. Without a ceiling the
 * reporter becomes the incident: it would spend the customer's bandwidth and hit the
 * server's rate limit, which then hides the reports that would have been useful. Five is
 * enough to capture a crash and its immediate aftermath.
 */
const MAX_REPORTS_PER_PAGE_LOAD = 5;
let reportsSent = 0;

/** Test seam — the counter is module-global and would leak between test cases. */
export function __resetClientErrorReporterForTests(): void {
  reportsSent = 0;
}

export interface ClientErrorReport {
  kind: ClientErrorKind;
  error: unknown;
  componentStack?: string | null;
  ref?: string | null;
}

/**
 * Send one crash report. Never throws, never rejects, never blocks a render.
 *
 * Deliberately not `async` from the caller's point of view: `componentDidCatch` runs
 * during React's commit phase, and anything awaited there delays the fallback screen the
 * customer is waiting for. The `catch` swallows everything for the same reason a crash
 * reporter must not be able to crash — including the case where `fetch` itself is
 * unavailable or the URL is blocked by an extension.
 */
export function reportClientError(report: ClientErrorReport): void {
  if (reportsSent >= MAX_REPORTS_PER_PAGE_LOAD) return;
  reportsSent += 1;

  const error = report.error;
  const body = {
    ref: report.ref ?? null,
    kind: report.kind,
    message: error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? ""),
    stack: error instanceof Error ? error.stack ?? null : null,
    componentStack: report.componentStack ?? null,
    /*
     * The path only. `window.location.href` would carry the query string, and on this
     * product that can contain a transaction reference or a one-time token. The server
     * scrubs those anyway, but the report should not be carrying them in the first place —
     * the route is what identifies the screen, and the rest is not ours to send.
     */
    route: typeof window !== "undefined" ? window.location.pathname : null,
    build: BUILD_ID,
    userAgent: typeof navigator !== "undefined" ? navigator.userAgent : null,
  };

  try {
    void fetch(`${API_BASE}/api/client-error`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      /*
       * `keepalive` so the request survives the navigation. The most valuable reports come
       * from crashes the customer responds to by reloading or leaving, and without this
       * the browser cancels the in-flight request on unload — losing exactly the reports
       * that describe the worst failures.
       */
      keepalive: true,
      /*
       * No credentials. The server attaches the session id itself when one exists, so
       * sending the cookie would buy nothing, and this is an endpoint that should not be
       * able to act on the customer's behalf even in principle.
       */
      credentials: "omit",
    }).catch(() => {});
  } catch {
    /* fetch unavailable or synchronously threw — nothing to do, and nothing to break. */
  }
}
