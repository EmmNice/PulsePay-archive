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
    const stripped = TELEMETRY.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const fn = stripped.slice(stripped.indexOf("async function sendCriticalAlert("));
    const end = fn.indexOf("\n}\n");
    expect(end, "could not find the end of sendCriticalAlert").toBeGreaterThan(0);
    const body = fn.slice(0, end);
    expect(body).not.toContain("process.env.ADMIN_EMAIL");
    expect(body).toContain("emailConfig.internalAlertEmail");
  });

  it("does not suppress the DATABASE record — only the email", () => {
    const log = TELEMETRY.slice(TELEMETRY.indexOf("export async function logSecurityEvent("));
    const upToInsert = log.slice(0, log.indexOf("db.insert(securityEvents)"));
    expect(upToInsert).not.toContain("NEVER_EMAIL");
    expect(log).toContain("db.insert(securityEvents)");
  });

  it("keeps the drift event at low severity too, so nothing depends on this list alone", () => {
    expect(TELEMETRY).toMatch(/admin_session_ip_drift:\s*"low"/);
  });

  it("does not silence anything a human could act on", () => {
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
  const APP = fs.readFileSync(path.join(path.resolve(__dirname, ".."), "app.ts"), "utf8");
  const ROUTES = fs.readFileSync(
    path.join(path.resolve(__dirname, ".."), "routes", "routes.ts"),
    "utf8",
  );
  const healthAt = APP.indexOf('app.get("/api/health"');
  const handler = APP.slice(healthAt, healthAt + 1400);

  it("returns the deployed commit", () => {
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

  it("is registered BEFORE the boot IIFE, so it can answer during boot", () => {
    expect(healthAt).toBeGreaterThan(-1);
    const bootIife = APP.indexOf("(async () => {");
    expect(bootIife).toBeGreaterThan(-1);
    expect(healthAt).toBeLessThan(bootIife);
  });

  it("does not report ready while still booting", () => {
    expect(handler).toMatch(/503/);
    expect(handler).toContain("booting");
  });

  it("is not also registered in routes.ts, where it would be dead code", () => {
    expect(ROUTES).not.toContain('app.get("/api/health"');
  });

  it("only reports ready after every route is registered", () => {
    const ready = APP.indexOf('bootState = "ready"');
    expect(ready).toBeGreaterThan(-1);
    expect(ready).toBeGreaterThan(APP.indexOf("registerWellKnownRoutes"));
  });
});
