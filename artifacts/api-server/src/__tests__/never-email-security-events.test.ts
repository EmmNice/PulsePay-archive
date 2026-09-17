/**
 * Some security events are recorded and must never be emailed.
 *
 * ## Why this exists as a hard rule rather than a severity
 *
 * `admin_session_ip_drift` fires on every admin API request whose source address differs
 * from the one the session cookie was issued to. On a Nigerian mobile network the carrier
 * reassigns the operator's public address every few minutes, so for a mobile administrator
 * that is nearly every request.
 *
 * It was reclassified from "high" to "low", and the alert channel was given a 30-minute
 * coalescing window. The administrator kept receiving batches of HIGH alerts about their
 * own legitimate session — five in the same minute.
 *
 * The lesson is not "the coalescing was wrong". It is that this event's noise depended on
 * several independent things all being right at once: the severity map, an explicit
 * severity at the call site, one coalescing map per process, and the running release
 * actually containing all of it. Any one of those being off restores the flood.
 *
 * So it is stated once, unconditionally: this type does not email. The event is still
 * written to `security_events` in full — that is where "which addresses has this session
 * been used from" is answered, and the email was never what made it answerable.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const TELEMETRY = fs.readFileSync(
  path.join(path.resolve(__dirname, ".."), "securityTelemetry.ts"),
  "utf8",
);

describe("the never-email list", () => {
  it("contains admin_session_ip_drift", () => {
    const at = TELEMETRY.indexOf("const NEVER_EMAIL");
    expect(at, "NEVER_EMAIL was removed").toBeGreaterThan(-1);
    const decl = TELEMETRY.slice(at, TELEMETRY.indexOf("]);", at));
    expect(decl).toContain('"admin_session_ip_drift"');
  });

  it("is checked FIRST in sendCriticalAlert, before any other condition", () => {
    /*
     * Ordering is the whole guarantee. Checked after the recipient read or the deliverability
     * probe it would still work today, but it would be one refactor away from being skipped —
     * and this is the third attempt at silencing this event.
     *
     * The marker was `"const adminEmail"`, naming the variable that held the recipient. Moving
     * that recipient off `process.env.ADMIN_EMAIL` renamed it, and `indexOf` then returned -1 —
     * so `slice(start, -1)` silently handed the assertion almost the ENTIRE file, which of course
     * contains the line it looks for. The test would have passed no matter where the NEVER_EMAIL
     * check had moved to, including after the send. A guard that cannot fail is not a guard, and
     * this one is the third attempt at silencing an event that had already escaped twice.
     *
     * Anchored on the recipient GUARD instead — the `if (!…) return;` that follows whatever the
     * variable is called — and the offsets are asserted to be real before being compared, so a
     * marker that stops matching fails loudly rather than quietly widening the window.
     */
    const fnAt = TELEMETRY.indexOf("async function sendCriticalAlert(");
    expect(fnAt, "sendCriticalAlert was renamed").toBeGreaterThan(-1);
    const fn = TELEMETRY.slice(fnAt);

    const neverAt = fn.indexOf("if (NEVER_EMAIL.has(type)) return;");
    expect(neverAt, "the NEVER_EMAIL check is gone from sendCriticalAlert").toBeGreaterThan(-1);

    const recipientAt = fn.indexOf("internalAlertEmail");
    expect(recipientAt, "the recipient is no longer read via internalAlertEmail").toBeGreaterThan(-1);

    const sendAt = fn.indexOf("sendEmail(");
    expect(sendAt, "sendCriticalAlert no longer sends").toBeGreaterThan(-1);

    expect(neverAt, "NEVER_EMAIL must be checked before the recipient is resolved").toBeLessThan(
      recipientAt,
    );
    expect(neverAt, "NEVER_EMAIL must be checked before anything is sent").toBeLessThan(sendAt);
  });

  it("resolves its recipient through emailConfig, never straight from ADMIN_EMAIL", () => {
    /*
     * ADMIN_EMAIL is an identity — `localAuth.ts` compares it to decide who the founder is. It is
     * not an alert destination, and using it as one delivered machine-generated security alerts
     * into the mailbox customers write to. Reading `process.env` here also meant this channel
     * bypassed the getter every other recipient goes through, so re-pointing alerts centrally had
     * no effect on it.
     *
     * Comments are STRIPPED before matching, and the reason is that the first version of this
     * assertion failed against correct code: the docblock at the recipient explains why
     * `process.env.ADMIN_EMAIL` is not used, so the test found the forbidden string in the prose
     * describing its absence. A test that cannot distinguish a thing from an explanation of the
     * thing gets "fixed" by deleting the explanation.
     *
     * Sliced on `"\n}\n"` rather than `"\n}"`, because this function's parameter list ends with
     * `\n}) {` — so `"\n}"` matched 184 characters in and the body under test was the signature.
     */
    const stripped = TELEMETRY.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const fn = stripped.slice(stripped.indexOf("async function sendCriticalAlert("));
    const end = fn.indexOf("\n}\n");
    expect(end, "could not find the end of sendCriticalAlert").toBeGreaterThan(0);
    const body = fn.slice(0, end);
    expect(body).not.toContain("process.env.ADMIN_EMAIL");
    expect(body).toContain("emailConfig.internalAlertEmail");
  });

  it("does not suppress the DATABASE record — only the email", () => {
    /*
     * The distinction that keeps this safe. Suppressing the record would destroy the audit
     * trail the event exists for; suppressing the email removes noise nobody could act on.
     * `logSecurityEvent` must insert unconditionally.
     */
    const log = TELEMETRY.slice(TELEMETRY.indexOf("export async function logSecurityEvent("));
    const upToInsert = log.slice(0, log.indexOf("db.insert(securityEvents)"));
    expect(upToInsert).not.toContain("NEVER_EMAIL");
    expect(log).toContain("db.insert(securityEvents)");
  });

  it("keeps the drift event at low severity too, so nothing depends on this list alone", () => {
    // Defence in depth: either mechanism alone would stop the email. Both are cheap.
    expect(TELEMETRY).toMatch(/admin_session_ip_drift:\s*"low"/);
  });

  it("does not silence anything a human could act on", () => {
    /*
     * A guard against this list growing into a way to quieten inconvenient alerts. Every
     * entry must be an event that is recorded for forensics and requires no response — if
     * somebody adds a fraud block or a break-glass reset here, that is a serious
     * regression and this test is where it should be argued about.
     */
    const at = TELEMETRY.indexOf("const NEVER_EMAIL");
    const decl = TELEMETRY.slice(at, TELEMETRY.indexOf("]);", at));
    for (const forbidden of [
      "fraud_block",
      "admin_force_reset_used",
      "admin_force_reset_fail",
      "virtual_account_number_collision",
      "inbound_credit_quarantined",
      "account_uniqueness_unenforced",
      "device_compromise_reported",
      "webhook_signature_fail",
    ]) {
      expect(decl, `${forbidden} must never be silenced`).not.toContain(forbidden);
    }
  });
});

describe("/api/health reports what is actually deployed", () => {
  /*
   * Read from app.ts, not routes.ts.
   *
   * The route moved, and the move IS the fix. `registerRoutes` runs after ~24 migrations
   * and `index.ts` starts listening without waiting for any of it, so a healthcheck
   * arriving during boot hit a bare Express 404 and Railway failed the deploy while the
   * migrations were still running — with the build itself perfectly fine. Two consecutive
   * production deploys failed that way, and both had added migrations.
   */
  const APP = fs.readFileSync(path.join(path.resolve(__dirname, ".."), "app.ts"), "utf8");
  const ROUTES = fs.readFileSync(
    path.join(path.resolve(__dirname, ".."), "routes", "routes.ts"),
    "utf8",
  );
  const healthAt = APP.indexOf('app.get("/api/health"');
  const handler = APP.slice(healthAt, healthAt + 1400);

  it("returns the deployed commit", () => {
    /*
     * Without this there is no way to distinguish "the fix does not work" from "the fix is
     * not running", and those need completely different responses. `app.ts` documents that
     * a failed boot leaves the platform serving the PREVIOUS release, so merged work can
     * sit undeployed behind a container that starts, listens and looks healthy.
     */
    expect(handler).toContain("RAILWAY_GIT_COMMIT_SHA");
  });

  it("reports process start time, so a deploy that did not take effect is visible", () => {
    expect(handler).toContain("startedAt");
  });

  it("says 'unknown' rather than inventing a value when the platform did not supply one", () => {
    expect(handler).toContain('?? "unknown"');
  });

  it("reports ok once ready, because Railway's healthcheck depends on it", () => {
    expect(handler).toContain('"ok"');
    expect(handler).toContain("bootState");
  });

  // ── The deploy failure these three exist to prevent ────────────────────────

  it("is registered BEFORE the boot IIFE, so it can answer during boot", () => {
    // The whole bug. A probe that only works once everything else is ready cannot report
    // on getting ready, and the platform fails the deploy while boot is still in progress.
    expect(healthAt).toBeGreaterThan(-1);
    const bootIife = APP.indexOf("(async () => {");
    expect(bootIife).toBeGreaterThan(-1);
    expect(healthAt).toBeLessThan(bootIife);
  });

  it("does not report ready while still booting", () => {
    /*
     * A cheerful 200 during boot would trade a failed deploy for a brief outage — the
     * platform would cut traffic to a container that 404s every API call. Worse, because
     * that one reaches customers.
     */
    expect(handler).toMatch(/503/);
    expect(handler).toContain("booting");
  });

  it("is not also registered in routes.ts, where it would be dead code", () => {
    // Express matches the first handler registered, so a second one would never run —
    // while looking authoritative to anyone reading routes.ts.
    expect(ROUTES).not.toContain('app.get("/api/health"');
  });

  it("only reports ready after every route is registered", () => {
    // `bootState = "ready"` must be the last thing the IIFE does. Setting it earlier would
    // declare the container ready while work was still outstanding.
    const ready = APP.indexOf('bootState = "ready"');
    expect(ready).toBeGreaterThan(-1);
    expect(ready).toBeGreaterThan(APP.indexOf("registerWellKnownRoutes"));
  });
});
