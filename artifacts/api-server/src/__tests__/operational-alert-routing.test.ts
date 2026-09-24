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
    process.env.ADMIN_EMAIL = "info@pulsepay.com.ng";
    expect(emailConfig.internalAlertEmail).toBeUndefined();
  });

  it("is undefined by default, and that is a valid configuration", () => {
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
    process.env.ADMIN_EMAIL = "Info@pulsepay.com.ng";
    process.env.SUPPORT_EMAIL = "info@pulsepay.com.ng";
    expect(emailConfig.internalAlertEmail).toBeUndefined();
  });

  it("keeps the customer inbox and the alert destination distinct", () => {
    process.env.SUPPORT_EMAIL = "info@pulsepay.com.ng";
    expect(emailConfig.customerInboxEmail).toBe("info@pulsepay.com.ng");
    expect(emailConfig.internalAlertEmail).toBeUndefined();
  });
});

describe("where a customer's own message is addressed", () => {
  it("always resolves, so an enquiry can never be sent to nobody", () => {
    expect(emailConfig.customerInboxEmail).toBe(DEFAULT_SUPPORT_ADDRESS);
    expect(emailConfig.customerInboxEmail).toBeTruthy();
  });

  it("prefers the configured mailbox", () => {
    process.env.SUPPORT_EMAIL = "info@pulsepay.com.ng";
    expect(emailConfig.customerInboxEmail).toBe("info@pulsepay.com.ng");
  });
});

const src = (p: string) =>
  readFileSync(join(__dirname, "..", p), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/^\s*import[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "");

const fnBody = (source: string, marker: string): string => {
  const at = source.indexOf(marker);
  expect(at, `${marker} not found — renamed or removed`).toBeGreaterThan(-1);
  const rest = source.slice(at);
  const end = rest.indexOf("\n}\n");
  return end > 0 ? rest.slice(0, end) : rest;
};

describe("no operational sender reads ADMIN_EMAIL as a recipient", () => {
  it("the security alert channel resolves through emailConfig", () => {
    const body = fnBody(src("securityTelemetry.ts"), "async function sendCriticalAlert(");
    expect(body).not.toContain("process.env.ADMIN_EMAIL");
    expect(body).toContain("emailConfig.internalAlertEmail");
  });

  it("the uptime monitor resolves through emailConfig", () => {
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
    const cfg = src("email/config.ts");
    expect(cfg).not.toContain("get escalationEmail");
    expect(cfg).toContain("get internalAlertEmail");
    expect(cfg).toContain("get customerInboxEmail");
    expect(cfg).not.toContain('env("SUPPORT_ESCALATION_EMAIL") ?? env("ADMIN_EMAIL")');
  });
});

describe("nothing PulsePay sends says \"SLA\"", () => {
  it("no email subject or body in the support notifier mentions it", () => {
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
    expect(watcher()).toContain("MAX_ALERTS_PER_SWEEP");
    expect(watcher()).toMatch(/alerted < MAX_ALERTS_PER_SWEEP/);
  });

  it("still stamps every overdue case, so the cap hides nothing from the queue", () => {
    const w = watcher();
    const stampAt = w.indexOf("slaBreachedAt: now");
    const capAt = w.indexOf("alerted < MAX_ALERTS_PER_SWEEP");
    expect(stampAt).toBeGreaterThan(-1);
    expect(capAt).toBeGreaterThan(-1);
    expect(stampAt, "the stamp must not be gated by the alert cap").toBeLessThan(capAt);
  });
});
