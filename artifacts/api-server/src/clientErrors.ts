/**
 * server/clientErrors.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Crash reports from customers' browsers.
 *
 * ## Why this exists
 *
 * The web app's error boundary reported to `console.error` and nowhere else. `console`
 * lives on the customer's machine, so a render crash was reported to nobody: the only
 * signal that ever reached us was a customer saying they had seen a grey screen — no
 * error, no stack, no route, no build. That is why the "Something went wrong" screen
 * could survive several deploys with nobody able to say what it was.
 *
 * This endpoint closes that loop. It is the smallest thing that makes a crash
 * diagnosable: what threw, on which route, in which build, and — when a session exists —
 * for whom.
 *
 * ## Why it is unauthenticated
 *
 * Because the boundary wraps the sign-in screen too. An endpoint that only accepted
 * reports from logged-in customers would miss every crash on the path to logging in,
 * which is the path where a crash costs the most.
 *
 * Being unauthenticated and client-supplied is also why everything below is defensive:
 * the body is attacker-controlled, so it is length-capped field by field, scrubbed of
 * anything that looks like a secret or personal data, and recorded at a severity that
 * cannot reach the email channel (see the `client_error` note in securityTelemetry.ts).
 * The response is always 204 — a reporter that gets an error back either retries in a
 * loop or, worse, throws inside the handler for the crash it was reporting.
 */

import type { Express, Request, Response } from "express";
import { clientErrorLimiter } from "./security";
import { getClientIp, logSecurityEvent } from "./securityTelemetry";

/**
 * Per-field length caps.
 *
 * A cap per field rather than one cap on the body, because the fields differ by two
 * orders of magnitude in how much they legitimately need and truncating the wrong one
 * loses the diagnosis. A stack is the payload; a route is a path.
 */
const LIMITS = {
  ref: 24,
  kind: 40,
  message: 300,
  stack: 2_000,
  componentStack: 1_500,
  route: 200,
  build: 40,
  userAgent: 200,
} as const;

/**
 * The report kinds the client is allowed to declare.
 *
 * A closed set, because this string is what an operator filters on. Free text would let
 * one client's typo split a recurring crash into two invisible halves — and would let a
 * caller write whatever it liked into a field an operator reads as a category.
 */
const KINDS = new Set([
  /* A React render threw and the boundary caught it. */
  "render",
  /*
   * A lazily-imported route chunk failed to load. Its own kind because it is almost never
   * a bug in the code that threw: it is a customer holding an old build after a deploy,
   * and it is handled by reloading rather than by fixing anything.
   */
  "chunk_load",
  /* An unhandled promise rejection or window error, reported outside the boundary. */
  "unhandled",
  /*
   * The PREVIOUS launch of the mobile app never finished starting up.
   *
   * Its own kind because it is the only report not sent by the run that failed. A native
   * crash — a faulting native module, a killed process — takes the JS context with it, so
   * there is nobody left to call this endpoint. `lib/launchDiagnostics.ts` writes a
   * breadcrumb as launch progresses and clears it once the app is running; a breadcrumb
   * still present at the NEXT launch means the previous one died, and the stage recorded in
   * it is how far it got.
   *
   * That distinction matters to whoever reads these: a `launch_failed` report has no stack,
   * because there was no caught exception. The stage name is the evidence, and it is the
   * only evidence a crash below the JS layer can leave behind.
   */
  "launch_failed",
]);

/**
 * Remove anything that must not be written to a log we keep.
 *
 * ## What this is defending against
 *
 * Stacks and component stacks are not neutral text. They routinely carry the full URL of
 * the failing page, which on this product can include a reference, an account number or a
 * one-time token in the query string. A crash report is worth having; it is not worth
 * copying a customer's bearer token into an append-only table to get it.
 *
 * ## Why patterns and not a whitelist
 *
 * A whitelist is not available here: the useful content of a stack is arbitrary code
 * identifiers, so there is no grammar to validate against. Patterns are therefore the
 * tool, and they are deliberately aggressive — over-redacting a stack costs a little
 * diagnostic detail, while under-redacting one writes a secret down permanently. When the
 * two trade off, redact.
 *
 * The digit rule is 6+ rather than 10+ (an NUBAN) so that card PANs, BVNs, NINs and
 * account numbers are all covered by one rule. Line and column numbers in a stack are
 * shorter than that, so the parts of a stack that matter survive.
 */
export function scrubClientText(input: string): string {
  return (
    input
      // Anything after a `?` or `#` in a URL: tokens, references, one-time codes.
      .replace(/([?#])[^\s)'"]{1,}/g, "$1[redacted]")
      // Email addresses.
      .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email]")
      // Bearer/JWT-shaped strings, before the digit rule can partially mangle them.
      .replace(/\b[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[token]")
      .replace(/\bBearer\s+[\w.\-+/=]+/gi, "Bearer [redacted]")
      // Runs of 6 or more digits: PANs, BVNs, NINs, account numbers, phone numbers.
      .replace(/\d{6,}/g, "[number]")
  );
}

/** Truncate, and say so — a silently cut stack reads like a stack that ended there. */
function cap(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const cleaned = scrubClientText(value.trim());
  if (!cleaned) return null;
  return cleaned.length > max ? `${cleaned.slice(0, max)}…[truncated]` : cleaned;
}

/**
 * The build id, validated rather than scrubbed.
 *
 * ## Why this cannot go through `cap`
 *
 * It did, and the scrubber destroyed it. `scrubClientText` replaces any run of six or more
 * digits with `[number]`, which is right for account numbers and BVNs — and a short git SHA
 * is frequently all digits. `c194719`, a real commit on this repository, came out as
 * `c[number]`.
 *
 * That is the worst possible field to lose. The build id is what answers "is this customer
 * simply running an old bundle?", which is the first question about any browser crash and
 * the difference between a real bug and a stale document. Scrubbing it would have quietly
 * removed the reason this field was added.
 *
 * ## Why a whitelist is available here, unlike for a stack
 *
 * Because this field has a grammar. It is a hex commit prefix, or the literal `dev` or
 * `unknown`. Anything else is not a build id, so it is dropped rather than recorded — which
 * also means this field can never be a channel for smuggling text past the scrubber.
 */
function buildOf(raw: unknown): string {
  if (typeof raw !== "string") return "?";
  const trimmed = raw.trim();
  if (/^[0-9a-f]{4,40}$/i.test(trimmed)) return trimmed;
  if (trimmed === "dev" || trimmed === "unknown") return trimmed;
  return "?";
}

export interface SanitisedClientError {
  ref: string | null;
  kind: string;
  message: string;
  details: string;
}

/**
 * Turn an arbitrary request body into the one line an operator reads.
 *
 * Pure, and exported, so the caps and the scrubbing can be tested without a server: the
 * thing worth pinning here is that a body carrying a token or a card number cannot
 * produce a record containing it.
 */
export function sanitiseClientError(body: unknown): SanitisedClientError {
  const b = (body ?? {}) as Record<string, unknown>;

  const rawKind = typeof b.kind === "string" ? b.kind.trim().toLowerCase() : "";
  /*
   * An unrecognised kind becomes "render" rather than being rejected. The report is more
   * valuable than the label: refusing the whole thing over a category we did not expect
   * would throw away the stack, which is the part that answers the question.
   */
  const kind = KINDS.has(rawKind) ? rawKind : "render";

  const message = cap(b.message, LIMITS.message) ?? "(no message)";
  const parts = [
    `kind=${kind}`,
    `route=${cap(b.route, LIMITS.route) ?? "?"}`,
    `build=${buildOf(b.build)}`,
    `msg=${message}`,
  ];
  const stack = cap(b.stack, LIMITS.stack);
  if (stack) parts.push(`stack=${stack}`);
  const componentStack = cap(b.componentStack, LIMITS.componentStack);
  if (componentStack) parts.push(`componentStack=${componentStack}`);
  const ua = cap(b.userAgent, LIMITS.userAgent);
  if (ua) parts.push(`ua=${ua}`);

  return {
    /*
     * The reference the customer can read off their screen. Client-generated on purpose:
     * it has to be on screen at the moment of the crash, which is before any round trip
     * has happened or is guaranteed to succeed. It is a correlation handle for support,
     * never an identifier we trust or look anything up by.
     */
    ref: cap(b.ref, LIMITS.ref),
    kind,
    message,
    details: parts.join(" | "),
  };
}

export function registerClientErrorRoute(app: Express): void {
  app.post("/api/client-error", clientErrorLimiter, async (req: Request, res: Response) => {
    /*
     * Answer first, record second.
     *
     * The caller is a browser that has already failed and is showing a fallback screen. It
     * must not be kept waiting on our database to find out that its report was accepted,
     * and it has nothing useful to do with the outcome either way.
     */
    res.status(204).end();

    try {
      const report = sanitiseClientError(req.body);
      await logSecurityEvent("client_error", {
        /*
         * Attached when a session happens to exist, never required. Most valuable reports
         * arrive with one — a crash on a customer's dashboard — but the ones from the
         * sign-in screen have no session by definition, and those still need recording.
         */
        userId: (req as any).session?.userId ?? null,
        ipAddress: getClientIp(req),
        endpoint: report.ref ? `client:${report.kind}:${report.ref}` : `client:${report.kind}`,
        details: report.details,
      });
    } catch {
      /*
       * Swallowed. This handler exists to make failures visible; it must not become a
       * source of them, and the response has already been sent so there is nothing left
       * to tell the caller.
       */
    }
  });
}
