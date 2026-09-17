/**
 * Operational alerts must not land in the mailbox customers write to.
 *
 * ## The incident
 *
 * Of the last 100 messages this deployment sent, THIRTY were machine-generated operational mail
 * delivered to `info@pulsepay.com.ng` — the founder's support mailbox. Twenty-four of those thirty
 * were the same stuck transfer reported over and over, plus four overdue-case alerts and a security
 * event. Not one was from a customer.
 *
 * The plan is 100 emails a day. So a third of the daily capacity was spent telling one person things
 * the admin console already showed them, and what it displaced was the mail a CUSTOMER cannot get any
 * other way: a password reset, a debit alert, a verification code. An operator has a console and a
 * queue. A customer has an inbox.
 *
 * ## The cause, which was one `??`
 *
 *     escalationEmail = SUPPORT_ESCALATION_EMAIL ?? ADMIN_EMAIL
 *
 * `ADMIN_EMAIL` is an IDENTITY, not a destination: `localAuth.ts` compares it to decide who the
 * founder is and `routes.ts` uses it to find the break-glass account. Chaining an alert recipient
 * onto it makes "who is the superadmin" silently answer "where do the robots write".
 *
 * ## Why these tests exist rather than just clearing a variable
 *
 * `ADMIN_EMAIL` is unset in production today, which is the only reason the flood stopped — and it is
 * luck, not design, because `audit-suite.ts` raises a HIGH severity finding when it is MISSING and
 * `startup-validation.ts` warns about it. An operator following PulsePay's own advice would set it
 * and silently restore the flood. These tests make that impossible instead of unlikely.
 */
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { emailConfig, DEFAULT_SUPPORT_ADDRESS } = await import("../email/config");

const ALERT_VARS = [
  "INTERNAL_ALERT_EMAIL",
  "ALERT_EMAIL",
  "SUPPORT_ESCALATION_EMAIL",
  "ADMIN_EMAIL",
  "SUPPORT_EMAIL",
] as const;

let saved: Record<string, string | undefined> = {};
beforeEach(() => {
  saved = {};
  for (const v of ALERT_VARS) {
    saved[v] = process.env[v];
    delete process.env[v];
  }
});
afterEach(() => {
  for (const v of ALERT_VARS) {
    if (saved[v] === undefined) delete process.env[v];
    else process.env[v] = saved[v];
  }
});

describe("where operational alerts are addressed", () => {
  it("does NOT fall back to ADMIN_EMAIL — the whole point", () => {
    /*
     * The single most important assertion in this file. If it ever fails, machine mail is being
     * delivered to whoever the superadmin is, which is how the incident happened.
     */
    process.env.ADMIN_EMAIL = "info@pulsepay.com.ng";
    expect(emailConfig.internalAlertEmail).toBeUndefined();
  });

  it("is undefined by default, and that is a valid configuration", () => {
    /*
     * Not a misconfiguration to be warned about. The owner's instruction, already recorded twice in
     * this codebase: "this notification should only be in admin panel not our email". Every
     * operational condition is written to `security_events` and the support queue — both rendered by
     * the admin panel — before email is ever considered.
     */
    expect(emailConfig.internalAlertEmail).toBeUndefined();
  });

  it("honours the variables that exist only to name an alert destination", () => {
    process.env.SUPPORT_ESCALATION_EMAIL = "ops@pulsepay.com.ng";
    expect(emailConfig.internalAlertEmail).toBe("ops@pulsepay.com.ng");

    process.env.ALERT_EMAIL = "alerts@pulsepay.com.ng";
    expect(emailConfig.internalAlertEmail).toBe("alerts@pulsepay.com.ng");

    process.env.INTERNAL_ALERT_EMAIL = "oncall@pulsepay.com.ng";
    expect(emailConfig.internalAlertEmail).toBe("oncall@pulsepay.com.ng");
  });

  it("ignores ADMIN_EMAIL even when it is the only address configured anywhere", () => {
    // The exact production shape that produced the flood: ADMIN_EMAIL set, nothing else.
    process.env.ADMIN_EMAIL = "Info@pulsepay.com.ng"; // capital I, as it was actually typed
    process.env.SUPPORT_EMAIL = "info@pulsepay.com.ng";
    expect(emailConfig.internalAlertEmail).toBeUndefined();
  });

  it("keeps the customer inbox and the alert destination distinct", () => {
    /*
     * They are opposites: one is where a person's words arrive, the other is where a robot writes.
     * Collapsing them is the defect. Configuring the customer mailbox must never, on its own, make
     * that mailbox an alert target.
     */
    process.env.SUPPORT_EMAIL = "info@pulsepay.com.ng";
    expect(emailConfig.customerInboxEmail).toBe("info@pulsepay.com.ng");
    expect(emailConfig.internalAlertEmail).toBeUndefined();
  });
});

describe("where a customer's own message is addressed", () => {
  it("always resolves, so an enquiry can never be sent to nobody", () => {
    /*
     * This was reachable and silent. The guest-enquiry alert resolved
     * `supportEmail ?? escalationEmail`, and with SUPPORT_EMAIL unset in production and
     * SUPPORT_ESCALATION_EMAIL/ADMIN_EMAIL also unset, a visitor writing in produced a row in the
     * table and no mail to anyone. A dropped alert is noise; a dropped customer is a lost customer.
     */
    expect(emailConfig.customerInboxEmail).toBe(DEFAULT_SUPPORT_ADDRESS);
    expect(emailConfig.customerInboxEmail).toBeTruthy();
  });

  it("prefers the configured mailbox", () => {
    process.env.SUPPORT_EMAIL = "info@pulsepay.com.ng";
    expect(emailConfig.customerInboxEmail).toBe("info@pulsepay.com.ng");
  });
});

// ── Source-level guards ─────────────────────────────────────────────────────

/**
 * Read a module with COMMENTS AND IMPORTS REMOVED.
 *
 * Both removals are load-bearing, and both were learned by writing this file wrong first:
 *
 * - Comments, because the docblock at each recipient explains why `process.env.ADMIN_EMAIL` is not
 *   used. Asserting `not.toContain("process.env.ADMIN_EMAIL")` against the raw source therefore
 *   failed on correct code, finding the forbidden string inside the prose describing its absence.
 *   A test that cannot tell a thing from an explanation of the thing gets "fixed" by deleting the
 *   explanation.
 *
 * - Imports, because `support/notify.ts` imports from `"./sla"`, so a search for the jargon "sla"
 *   matched a module path. The identifiers that legitimately contain it — `slaFor`, `evaluateSla`,
 *   `slaBreachedAt` — survive stripping and are excluded by word boundaries instead: none of them
 *   has a boundary immediately after "sla".
 */
const src = (p: string) =>
  readFileSync(join(__dirname, "..", p), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/^\s*import[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "");

/**
 * The body of a top-level function, sliced by STRUCTURE.
 *
 * `"\n}"` is the obvious choice and it is wrong here: `sendCriticalAlert`'s parameter list ends with
 * `\n}) {`, so it matched 184 characters in and every assertion then ran against the signature —
 * passing or failing for reasons unrelated to the body. `"\n}\n"` requires the brace to be alone on
 * its line, which only the real function end is.
 */
const fnBody = (source: string, marker: string): string => {
  const at = source.indexOf(marker);
  expect(at, `${marker} not found — renamed or removed`).toBeGreaterThan(-1);
  const rest = source.slice(at);
  const end = rest.indexOf("\n}\n");
  return end > 0 ? rest.slice(0, end) : rest;
};

describe("no operational sender reads ADMIN_EMAIL as a recipient", () => {
  /*
   * Asserted against the source because the alternative is booting three schedulers and a security
   * pipeline to observe one string. Two of these three read `process.env` DIRECTLY, which is what
   * made the routing un-fixable centrally: the getter every other recipient goes through was
   * bypassed, so pointing alerts somewhere else had no effect on them.
   */
  it("the security alert channel resolves through emailConfig", () => {
    const body = fnBody(src("securityTelemetry.ts"), "async function sendCriticalAlert(");
    expect(body).not.toContain("process.env.ADMIN_EMAIL");
    expect(body).toContain("emailConfig.internalAlertEmail");
  });

  it("the uptime monitor resolves through emailConfig", () => {
    /*
     * The one operational alert that legitimately stays on email, because it reports "the database
     * is unreachable" and a panel that reads that database cannot show it. It still must not be
     * addressed to the founder's support mailbox.
     */
    const body = src("routes/routes.ts");
    const at = body.indexOf("PulsePay is DOWN");
    expect(at, "the uptime monitor's DOWN alert was renamed or removed").toBeGreaterThan(-1);
    const monitor = body.slice(Math.max(0, at - 2500), at + 500);
    expect(monitor).not.toContain("process.env.ADMIN_EMAIL");
    expect(monitor).not.toContain("process.env.ALERT_EMAIL");
    expect(monitor).toContain("emailConfig.internalAlertEmail");
  });

  it("the overdue-case alert resolves through emailConfig", () => {
    const body = fnBody(src("support/notify.ts"), "export async function alertCaseOverdue");
    expect(body).toContain("emailConfig.internalAlertEmail");
    expect(body).not.toContain("escalationEmail");
  });

  it("the customer-inbox and alert getters are the only recipient resolution in email config", () => {
    // `escalationEmail` was the leaking getter. It must not come back.
    const cfg = src("email/config.ts");
    expect(cfg).not.toContain("get escalationEmail");
    expect(cfg).toContain("get internalAlertEmail");
    expect(cfg).toContain("get customerInboxEmail");
    // And the chain itself, spelled out, must be gone.
    expect(cfg).not.toContain('env("SUPPORT_ESCALATION_EMAIL") ?? env("ADMIN_EMAIL")');
  });
});

describe("nothing PulsePay sends says \"SLA\"", () => {
  /*
   * Internal jargon that had leaked into a subject line — `[SLA BREACH] PP-903238 …` — and a subject
   * IS a message. The customer-facing copy was already careful about this (`support/sla.ts` and the
   * assistant prompt both forbid mentioning targets or queues to customers); the internal alert was
   * not, and it is the one that reached a human inbox.
   *
   * Scanned across every module that composes outbound mail rather than just the one that regressed.
   * Comments and docblocks are stripped first: this file and its subjects legitimately DISCUSS the
   * word, and a test that cannot tell prose about a thing from the thing is the kind that gets
   * "fixed" by deleting the explanation.
   */
  it("no email subject or body in the support notifier mentions it", () => {
    /*
     * Word-bounded, so the identifiers that must keep the acronym are not false positives:
     * `slaFor`, `evaluateSla` and `slaBreachedAt` all continue with a word character, and the
     * `"./sla"` module path is removed with the imports by `src`. What IS caught is the jargon
     * standing alone — which is the only form that can reach an inbox.
     */
    expect(src("support/notify.ts")).not.toMatch(/\bsla\b/i);
  });

  it("no operational alert subject mentions it", () => {
    const routes = src("routes/routes.ts");
    const at = routes.indexOf("function startOverdueCaseWatcher");
    expect(at, "the overdue-case watcher was renamed or removed").toBeGreaterThan(-1);
    expect(routes.slice(at, at + 4000)).not.toMatch(/\bsla\b/i);
  });

  it("the overdue-case subject names the target in plain words", () => {
    const fn = src("support/notify.ts");
    const body = fn.slice(fn.indexOf("export async function alertCaseOverdue"));
    expect(body).toContain("[Overdue case]");
    expect(body).toMatch(/first reply|resolution/);
  });
});

describe("one sweep cannot spend the day's sending quota", () => {
  const watcher = () => {
    const body = src("routes/routes.ts");
    const at = body.indexOf("function startOverdueCaseWatcher");
    expect(at, "the overdue-case watcher was renamed or removed").toBeGreaterThan(-1);
    return body.slice(at, at + 4000);
  };

  it("caps how many overdue cases a single pass emails about", () => {
    /*
     * The per-ticket guard bounds repetition of ONE case, not the number of cases. A backlog ageing
     * past its target together — a quiet weekend, or one incident opening many cases — becomes N
     * emails in a single ten-minute pass, and the query is capped at 500. On a 100-a-day plan one
     * sweep could spend five days of quota.
     */
    expect(watcher()).toContain("MAX_ALERTS_PER_SWEEP");
    expect(watcher()).toMatch(/alerted < MAX_ALERTS_PER_SWEEP/);
  });

  it("still stamps every overdue case, so the cap hides nothing from the queue", () => {
    /*
     * The distinction that keeps the cap safe, and the same one `never-email-security-events.test.ts`
     * makes about the event log: ration the interruption, never the record. The stamp must happen
     * before and outside the cap.
     */
    const w = watcher();
    const stampAt = w.indexOf("slaBreachedAt: now");
    const capAt = w.indexOf("alerted < MAX_ALERTS_PER_SWEEP");
    expect(stampAt).toBeGreaterThan(-1);
    expect(capAt).toBeGreaterThan(-1);
    expect(stampAt, "the stamp must not be gated by the alert cap").toBeLessThan(capAt);
  });
});
