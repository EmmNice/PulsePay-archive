/**
 * The operator's email inbox was the security console.
 *
 * ## The complaint
 *
 * `[PulsePay 🚨 HIGH] Security event: kyc_upgrade_stuck_pending` and
 * `[PulsePay 🚨 HIGH] Security event: webhook_secret_missing` arriving in a personal inbox,
 * repeatedly, when the admin panel is where they belong — and while email should be reserved
 * for messages customers actually send to support.
 *
 * ## Why the two existing throttles could not fix it
 *
 * Both are volume controls, and volume was not the problem. `ALERT_COALESCE_WINDOW_OVERRIDES`
 * already gives both of these types a 24-hour window, but `recentAlerts` is a per-process
 * `Map`, so N replicas send N emails per window and the effective rate is unbounded in the
 * only dimension that is not under this code's control. `SEVERITY_MAP` is one
 * `options.severity` override away from being bypassed at any of ~200 call sites.
 *
 * The real question is not how often a high-severity event may email. It is whether email is
 * the right channel for that class of event at all. It is not: an email is a push into
 * somebody's day, and both of these describe conditions that persist for days and are
 * re-detected on a schedule. They need a queue.
 *
 * ## The change
 *
 * `critical` still emails, because for a break-glass admin reset or a quarantined inbound
 * credit the delay until somebody next opens the console IS the problem. `high` and below go
 * to the panel, which now has the filters, pagination and acknowledgement that make working
 * a queue possible — the absence of which is why email was doing the job.
 *
 * The threshold is `SECURITY_ALERT_EMAIL_MIN_SEVERITY`, so this is an operational setting
 * rather than a value baked into a release.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { securityEmailThreshold, emailWorthy, SEVERITY_MAP } = await import(
  "../securityTelemetry"
);

function read(rel: string): string {
  return fs.readFileSync(path.join(__dirname, "..", rel), "utf8").replace(/\r\n/g, "\n");
}

/** Comments stripped, so an assertion cannot pass against the prose describing the fix. */
function codeOnly(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const TELEMETRY = read("securityTelemetry.ts");
const ROUTES = codeOnly(read("routes/routes.ts"));
const MIGRATION = read("migrate_security.ts");

describe("the email threshold", () => {
  it("defaults to critical, so high-severity events stop emailing", () => {
    expect(securityEmailThreshold(undefined)).toBe("critical");
    expect(securityEmailThreshold("")).toBe("critical");
  });

  it("silences the two event types that were flooding the inbox", () => {
    // Both are `high`. Pinned via SEVERITY_MAP rather than a literal so this stays true if
    // the mapping is what changes.
    expect(SEVERITY_MAP.kyc_upgrade_stuck_pending).toBe("high");
    expect(SEVERITY_MAP.webhook_secret_missing).toBe("high");
    expect(emailWorthy("high")).toBe(false);
  });

  it("still emails the events where waiting for someone to open the console is the problem", () => {
    for (const type of [
      "admin_force_reset_used",
      "inbound_credit_quarantined",
      "virtual_account_number_collision",
      "fraud_block",
    ] as const) {
      const severity = SEVERITY_MAP[type];
      expect(
        emailWorthy(severity),
        `${type} (${severity}) must still reach the email channel`,
      ).toBe(true);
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

  it("falls back to the default on a typo rather than switching the channel off", () => {
    /*
     * The direction matters. `SECURITY_ALERT_EMAIL_MN_SEVERITY=none` or a value of `nome`
     * must not read as "disabled" — a misspelling in an environment variable must never
     * silently disable an alerting channel, because nothing would ever reveal it.
     */
    expect(securityEmailThreshold("nome")).toBe("critical");
    expect(securityEmailThreshold("HIGHEST")).toBe("critical");
    expect(securityEmailThreshold("0")).toBe("critical");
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
    /*
     * The same guarantee never-email-security-events.test.ts protects for NEVER_EMAIL.
     * Rationing the email must never ration the audit trail — the event log is what an
     * investigation reads, and the email was never what made it readable.
     */
    const fn = TELEMETRY.slice(TELEMETRY.indexOf("export async function logSecurityEvent("));
    const upToInsert = fn.slice(0, fn.indexOf("db.insert(securityEvents)"));
    expect(upToInsert).not.toContain("emailWorthy");
    expect(upToInsert).not.toContain("securityEmailThreshold");
    expect(fn).toContain("db.insert(securityEvents)");
  });

  it("still logs high and critical to the console regardless of the threshold", () => {
    /*
     * The console is free, always available, and is where an operator looks when something
     * is wrong right now. Nesting the email decision inside this branch is what made the
     * setting one-directional — see the next test.
     */
    const fn = codeOnly(
      TELEMETRY.slice(TELEMETRY.indexOf("export async function logSecurityEvent(")),
    );
    expect(fn).toContain('if (severity === "critical" || severity === "high")');
    expect(fn).toContain("[SECURITY ${severity.toUpperCase()}]");
  });

  it("asks the threshold independently of the console branch", () => {
    /*
     * The email call used to sit INSIDE the high/critical console branch, which meant the
     * threshold could only ever be tightened: setting it to `medium` would look like it
     * worked and do nothing, because a medium event never reached the call. A setting that
     * silently ignores half its range is worse than no setting.
     */
    const fn = codeOnly(
      TELEMETRY.slice(TELEMETRY.indexOf("export async function logSecurityEvent(")),
    );
    const consoleAt = fn.indexOf("[SECURITY ${severity.toUpperCase()}]");
    const guardAt = fn.indexOf("if (emailWorthy(severity))");
    expect(guardAt).toBeGreaterThan(-1);
    // The email guard is its own statement, after the console block has closed.
    expect(guardAt).toBeGreaterThan(consoleAt);
    expect(fn.slice(guardAt)).toContain("sendCriticalAlert(type, severity, options)");
  });

  it("keeps NEVER_EMAIL ahead of the threshold check", () => {
    // NEVER_EMAIL is unconditional and must stay the first thing sendCriticalAlert does,
    // per never-email-security-events.test.ts. The threshold sits immediately after it.
    const fn = TELEMETRY.slice(TELEMETRY.indexOf("async function sendCriticalAlert("));
    const neverAt = fn.indexOf("if (NEVER_EMAIL.has(type)) return;");
    const worthyAt = fn.indexOf("if (!emailWorthy(severity)) return;");
    const emailAt = fn.indexOf("const adminEmail");
    expect(neverAt).toBeGreaterThan(-1);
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
    /*
     * The bug: two `.where()` calls on a `$dynamic()` builder. Drizzle REPLACES the clause
     * each time, so `?severity=critical&type=fraud_block` filtered by type alone — and
     * returned a list the operator believed was narrowed by severity. A filter that quietly
     * does nothing is worse than one that errors.
     */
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
    // A negative offset makes Postgres error, and an unbounded limit is a way to pull the
    // fastest-growing table in the system through one request.
    expect(handler).toContain("Math.min(Math.max(parseInt");
    expect(handler).toContain('Math.max(parseInt(String(req.query.offset ?? "0")) || 0, 0)');
  });

  it("exposes an outstanding count for the tab badge", () => {
    const summary = ROUTES.slice(
      ROUTES.indexOf('app.get("/api/admin/security-events/summary"'),
      ROUTES.indexOf('app.post("/api/admin/security-events/acknowledge"'),
    );
    expect(summary).toContain("needsAttention");
    // High and critical only — a permanently-lit badge is the same failure as the inbox.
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
      /*
       * The obvious client behaviour is "acknowledge everything on screen", so re-sending an
       * already-acknowledged id has to be harmless AND must not replace the record of who
       * first dealt with it.
       */
      expect(ack).toContain("isNull(securityEvents.acknowledgedAt)");
    });

    it("bounds the number of ids so one request cannot issue an unbounded UPDATE", () => {
      expect(ack).toContain("ids.length > 500");
    });

    it("rejects non-numeric and non-positive ids rather than coercing them", () => {
      expect(ack).toContain("Number.isSafeInteger(n) && n > 0");
    });

    it("is admin-gated like every other route in this group", () => {
      expect(ack).toContain("isAuthenticated, isAdminMiddleware");
    });
  });
});

describe("the acknowledgement columns are migrated, not just declared", () => {
  it("adds the columns idempotently", () => {
    /*
     * Deploys do not run `drizzle-kit push`, so a column that exists only in schema.ts does
     * not exist in production — the same reasoning every other migrate_*.ts here records.
     * Without this the new endpoints would 500 on a column that does not exist.
     */
    for (const column of ["acknowledged_at", "acknowledged_by", "acknowledged_note"]) {
      expect(MIGRATION).toContain(
        `ALTER TABLE security_events ADD COLUMN IF NOT EXISTS ${column}`,
      );
    }
  });

  it("indexes the outstanding rows, which is the query the badge runs", () => {
    expect(MIGRATION).toContain("security_events_unacked_idx");
    // Partial, so the index tracks the backlog rather than the whole history of the
    // fastest-growing table in the system.
    expect(MIGRATION).toMatch(/security_events_unacked_idx[\s\S]{0,200}WHERE acknowledged_at IS NULL/);
  });
});
