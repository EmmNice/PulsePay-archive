import { describe, it, expect, vi } from "vitest";
import fs from "fs";
import path from "path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { securityEmailThreshold, emailWorthy, SEVERITY_MAP } = await import(
  "../securityTelemetry"
);

function read(rel: string): string {
  return fs.readFileSync(path.join(__dirname, "..", rel), "utf8").replace(/\r\n/g, "\n");
}

function codeOnly(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const TELEMETRY = read("securityTelemetry.ts");
const ROUTES = codeOnly(read("routes/routes.ts"));
const MIGRATION = read("migrate_security.ts");

describe("the email threshold", () => {
  it("defaults to none, so no severity emails staff unless it is switched on", () => {
    expect(securityEmailThreshold(undefined)).toBe("none");
    expect(securityEmailThreshold("")).toBe("none");
    expect(securityEmailThreshold("   ")).toBe("none");
    expect(emailWorthy("critical")).toBe(false);
    expect(emailWorthy("high")).toBe(false);
  });

  it("silences the two event types that were flooding the inbox", () => {
    expect(SEVERITY_MAP.kyc_upgrade_stuck_pending).toBe("high");
    expect(SEVERITY_MAP.webhook_secret_missing).toBe("high");
    expect(emailWorthy("high")).toBe(false);
  });

  it("reaches the email channel for break-glass events once it is switched on", () => {
    for (const type of [
      "admin_force_reset_used",
      "inbound_credit_quarantined",
      "virtual_account_number_collision",
      "fraud_block",
    ] as const) {
      const severity = SEVERITY_MAP[type];
      expect(
        emailWorthy(severity, "critical"),
        `${type} (${severity}) must reach the email channel when it is enabled`,
      ).toBe(true);
      expect(
        TELEMETRY.slice(
          TELEMETRY.indexOf("const NEVER_EMAIL"),
          TELEMETRY.indexOf("]);", TELEMETRY.indexOf("const NEVER_EMAIL")),
        ),
        `${type} is in NEVER_EMAIL, so the threshold cannot reach it`,
      ).not.toContain(type);
    }
  });

  it("routes staff-operations alerts to the panel, which is what the flood was", () => {
    for (const type of [
      "transfer_stuck_pending",
      "transfer_refund_awaiting_approval",
      "provider_float_low",
      "reconciliation_mismatch",
    ] as const) {
      expect(SEVERITY_MAP[type], `${type} needs a severity to be rankable`).toBeDefined();
      expect(emailWorthy(SEVERITY_MAP[type]), `${type} must not email by default`).toBe(false);
    }
  });

  it("accepts an explicit severity name", () => {
    expect(securityEmailThreshold("high")).toBe("high");
    expect(securityEmailThreshold("HIGH")).toBe("high");
    expect(securityEmailThreshold("  medium  ")).toBe("medium");
    expect(emailWorthy("high", "high")).toBe(true);
    expect(emailWorthy("medium", "high")).toBe(false);
  });

  it("accepts none, so security email can be switched off entirely", () => {
    expect(securityEmailThreshold("none")).toBe("none");
    expect(securityEmailThreshold("off")).toBe("none");
    expect(emailWorthy("critical", "none")).toBe(false);
  });

  it("falls back to critical on a typo rather than switching the channel off", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(securityEmailThreshold("nome")).toBe("critical");
      expect(securityEmailThreshold("HIGHEST")).toBe("critical");
      expect(securityEmailThreshold("0")).toBe("critical");
    } finally {
      spy.mockRestore();
    }
  });

  it("says so on the console when it rejects a value, since the fallback is a surprise", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      securityEmailThreshold("nome");
      expect(spy).toHaveBeenCalledTimes(1);
      const message = String(spy.mock.calls[0]?.[0] ?? "");
      expect(message).toContain("SECURITY_ALERT_EMAIL_MIN_SEVERITY");
      expect(message, "the rejected value must be quoted back").toContain("nome");
      expect(message, "the accepted values must be listed").toContain("critical");
      expect(message, "and how to actually disable it").toContain("none");
    } finally {
      spy.mockRestore();
    }
  });

  it("does not warn for the cases that are not mistakes", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const value of [undefined, "", "  ", "none", "off", "high", "CRITICAL"]) {
        securityEmailThreshold(value);
      }
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("ranks severities so a threshold is a floor and not an equality test", () => {
    expect(emailWorthy("critical", "high")).toBe(true);
    expect(emailWorthy("low", "low")).toBe(true);
    expect(emailWorthy("medium", "low")).toBe(true);
    expect(emailWorthy("low", "medium")).toBe(false);
  });
});

describe("the threshold cannot affect the event record", () => {
  it("logSecurityEvent inserts before it consults the threshold", () => {
    const fn = TELEMETRY.slice(TELEMETRY.indexOf("export async function logSecurityEvent("));
    const upToInsert = fn.slice(0, fn.indexOf("db.insert(securityEvents)"));
    expect(upToInsert).not.toContain("emailWorthy");
    expect(upToInsert).not.toContain("securityEmailThreshold");
    expect(fn).toContain("db.insert(securityEvents)");
  });

  it("still logs high and critical to the console regardless of the threshold", () => {
    const fn = codeOnly(
      TELEMETRY.slice(TELEMETRY.indexOf("export async function logSecurityEvent(")),
    );
    expect(fn).toContain('if (severity === "critical" || severity === "high")');
    expect(fn).toContain("[SECURITY ${severity.toUpperCase()}]");
  });

  it("asks the threshold independently of the console branch", () => {
    const fn = codeOnly(
      TELEMETRY.slice(TELEMETRY.indexOf("export async function logSecurityEvent(")),
    );
    const consoleAt = fn.indexOf("[SECURITY ${severity.toUpperCase()}]");
    const guardAt = fn.indexOf("if (emailWorthy(severity))");
    expect(guardAt).toBeGreaterThan(-1);
    expect(guardAt).toBeGreaterThan(consoleAt);
    expect(fn.slice(guardAt)).toContain("sendCriticalAlert(type, severity, options)");
  });

  it("keeps NEVER_EMAIL ahead of the threshold check", () => {
    const fn = TELEMETRY.slice(TELEMETRY.indexOf("async function sendCriticalAlert("));
    const neverAt = fn.indexOf("if (NEVER_EMAIL.has(type)) return;");
    const worthyAt = fn.indexOf("if (!emailWorthy(severity)) return;");
    const emailAt = fn.indexOf("internalAlertEmail;");
    expect(neverAt).toBeGreaterThan(-1);
    expect(emailAt, "the recipient guard was renamed — update this marker").toBeGreaterThan(-1);
    expect(worthyAt).toBeGreaterThan(neverAt);
    expect(emailAt).toBeGreaterThan(worthyAt);
  });
});

describe("the admin queue can replace the inbox", () => {
  const handler = ROUTES.slice(
    ROUTES.indexOf('app.get("/api/admin/security-events"'),
    ROUTES.indexOf('app.get("/api/admin/security-events/summary"'),
  );

  it("combines filters with AND instead of replacing them", () => {
    expect(handler).not.toContain("$dynamic()");
    expect(handler).toContain("and(...filters)");
  });

  it("reports a total, so the console can page rather than showing the newest hundred", () => {
    expect(handler).toContain("count(*)::int");
    expect(handler).toContain("hasMore");
    expect(handler).toContain("events: rows");
  });

  it("can filter to outstanding events", () => {
    expect(handler).toContain('state === "open"');
    expect(handler).toContain("isNull(securityEvents.acknowledgedAt)");
    expect(handler).toContain('state === "acknowledged"');
    expect(handler).toContain("isNotNull(securityEvents.acknowledgedAt)");
  });

  it("clamps limit and offset", () => {
    expect(handler).toContain("Math.min(Math.max(parseInt");
    expect(handler).toContain('Math.max(parseInt(String(req.query.offset ?? "0")) || 0, 0)');
  });

  it("exposes an outstanding count for the tab badge", () => {
    const summary = ROUTES.slice(
      ROUTES.indexOf('app.get("/api/admin/security-events/summary"'),
      ROUTES.indexOf('app.post("/api/admin/security-events/acknowledge"'),
    );
    expect(summary).toContain("needsAttention");
    expect(summary).toContain("bySeverity.high");
    expect(summary).toContain("bySeverity.critical");
    expect(summary).toContain("isNull(securityEvents.acknowledgedAt)");
  });

  describe("acknowledgement", () => {
    const ack = ROUTES.slice(
      ROUTES.indexOf('app.post("/api/admin/security-events/acknowledge"'),
      ROUTES.indexOf('app.get("/api/admin/security/verify"'),
    );

    it("records who and when", () => {
      expect(ack).toContain("acknowledgedAt: new Date()");
      expect(ack).toContain("acknowledgedBy: adminId");
    });

    it("does not overwrite an existing acknowledgement", () => {
      expect(ack).toContain("isNull(securityEvents.acknowledgedAt)");
    });

    it("bounds the number of ids so one request cannot issue an unbounded UPDATE", () => {
      expect(ack).toContain("ids.length > 500");
    });

    it("rejects non-numeric and non-positive ids rather than coercing them", () => {
      expect(ack).toContain("Number.isSafeInteger(n) && n > 0");
    });

    it("is admin-gated like every other route in this group", () => {
      expect(ack).toContain("isAdminMiddleware");
    });
  });
});

describe("the acknowledgement columns are migrated, not just declared", () => {
  it("adds the columns idempotently", () => {
    for (const column of ["acknowledged_at", "acknowledged_by", "acknowledged_note"]) {
      expect(MIGRATION).toContain(
        `ALTER TABLE security_events ADD COLUMN IF NOT EXISTS ${column}`,
      );
    }
  });

  it("indexes the outstanding rows, which is the query the badge runs", () => {
    expect(MIGRATION).toContain("security_events_unacked_idx");
    expect(MIGRATION).toMatch(/security_events_unacked_idx[\s\S]{0,200}WHERE acknowledged_at IS NULL/);
  });
});
