import { describe, it, expect, beforeEach } from "vitest";
import fs from "fs";
import path from "path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const {
  alertCoalescing,
  __resetAlertCoalescingForTests,
  SEVERITY_MAP,
} = await import("../securityTelemetry.js");
const { sameAdminNetwork } = await import("../admin-session.js");
const {
  shouldRecordAdminIpDrift,
  __resetAdminIpDriftCacheForTests,
} = await import("../admin-session-drift.js");

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

beforeEach(() => {
  __resetAlertCoalescingForTests();
  __resetAdminIpDriftCacheForTests();
});

describe("the alert channel coalesces repeats", () => {
  it("emails the first occurrence and swallows the rest of the window", () => {
    const t0 = 1_000_000;
    expect(alertCoalescing("admin_session_ip_drift", "admin-1", t0).send).toBe(true);

    let sent = 0;
    for (let i = 1; i <= 400; i++) {
      if (alertCoalescing("admin_session_ip_drift", "admin-1", t0 + i * 3000).send) sent++;
    }
    expect(sent).toBe(0);
  });

  it("reports how many were suppressed, so the volume is never invisible", () => {
    const t0 = 1_000_000;
    alertCoalescing("admin_suspicious", "admin-1", t0);
    for (let i = 1; i <= 9; i++) alertCoalescing("admin_suspicious", "admin-1", t0 + i * MINUTE);

    const next = alertCoalescing("admin_suspicious", "admin-1", t0 + 31 * MINUTE);
    expect(next.send).toBe(true);
    expect(next.suppressedSincePrevious).toBe(9);
  });

  it("starts a fresh window after 30 minutes rather than silencing for ever", () => {
    const t0 = 1_000_000;
    expect(alertCoalescing("admin_ip_refused", "admin-1", t0).send).toBe(true);
    expect(alertCoalescing("admin_ip_refused", "admin-1", t0 + 29 * MINUTE).send).toBe(false);
    expect(alertCoalescing("admin_ip_refused", "admin-1", t0 + 31 * MINUTE).send).toBe(true);
  });

  it("keeps different event types and different accounts independent", () => {
    const t0 = 1_000_000;
    expect(alertCoalescing("admin_session_ip_drift", "admin-1", t0).send).toBe(true);
    expect(alertCoalescing("admin_session_ip_drift", "admin-1", t0 + MINUTE).send).toBe(false);

    expect(alertCoalescing("fraud_block", "admin-1", t0 + MINUTE).send).toBe(true);
    expect(alertCoalescing("admin_session_ip_drift", "admin-2", t0 + MINUTE).send).toBe(true);
  });

  it("does not key on IP or endpoint, which is what made the flood possible", () => {
    const t0 = 1_000_000;
    expect(alertCoalescing("admin_session_ip_drift", "admin-1", t0).send).toBe(true);
    expect(alertCoalescing("admin_session_ip_drift", "admin-1", t0 + MINUTE).send).toBe(false);
    expect(alertCoalescing.length).toBeLessThanOrEqual(3);
  });

  it("is bounded, so provoked events cannot exhaust memory", () => {
    const t0 = 1_000_000;
    for (let i = 0; i < 3000; i++) {
      alertCoalescing("admin_forbidden", `user-${i}`, t0 + i);
    }
    expect(alertCoalescing("admin_forbidden", "user-0", t0 + 3001).send).toBe(true);
  });
});

describe("carrier rotation is told apart from a real network change", () => {
  it("treats a different address on the same /16 as routine", () => {
    expect(sameAdminNetwork("102.91.104.187", "102.91.98.12")).toBe(true);
    expect(sameAdminNetwork("102.91.104.187", "102.91.104.187")).toBe(true);
  });

  it("treats a move to another network as NOT routine", () => {
    expect(sameAdminNetwork("102.91.104.187", "197.210.55.4")).toBe(false);
    expect(sameAdminNetwork("102.91.104.187", "8.8.8.8")).toBe(false);
  });

  it("unwraps IPv4-mapped IPv6, which Express reports on a dual-stack listener", () => {
    expect(sameAdminNetwork("::ffff:102.91.104.187", "102.91.98.12")).toBe(true);
    expect(sameAdminNetwork("::ffff:102.91.104.187", "::ffff:102.91.98.12")).toBe(true);
  });

  it("compares IPv6 on the first two hextets, handling :: elision", () => {
    expect(sameAdminNetwork("2001:db8:1234::1", "2001:db8:9999::2")).toBe(true);
    expect(sameAdminNetwork("2001:db8::1", "2001:db9::1")).toBe(false);
    expect(sameAdminNetwork("2001:0db8::1", "2001:db8:5::9")).toBe(true);
    expect(sameAdminNetwork("::1", "2001:db8::1")).toBe(false);
  });

  it("treats a change of address family as a real change", () => {
    expect(sameAdminNetwork("102.91.104.187", "2001:db8::1")).toBe(false);
  });

  it("refuses to call an unknown address routine", () => {
    expect(sameAdminNetwork("", "102.91.104.187")).toBe(false);
    expect(sameAdminNetwork("102.91.104.187", "")).toBe(false);
    expect(sameAdminNetwork("unknown", "102.91.104.187")).toBe(false);
  });
});

describe("one audit row per address, not per request", () => {
  it("records a newly seen address once, however many requests follow", () => {
    const t0 = 1_000_000;
    expect(shouldRecordAdminIpDrift("admin-1", 500, "102.91.104.187", t0)).toBe(true);
    for (let i = 1; i <= 50; i++) {
      expect(shouldRecordAdminIpDrift("admin-1", 500, "102.91.104.187", t0 + i * 1000)).toBe(false);
    }
  });

  it("records each NEW address, because the set of addresses is the actual signal", () => {
    const t0 = 1_000_000;
    expect(shouldRecordAdminIpDrift("admin-1", 500, "102.91.104.187", t0)).toBe(true);
    expect(shouldRecordAdminIpDrift("admin-1", 500, "102.91.98.12", t0 + MINUTE)).toBe(true);
    expect(shouldRecordAdminIpDrift("admin-1", 500, "102.91.104.187", t0 + 2 * MINUTE)).toBe(false);
  });

  it("re-reports addresses for a NEW session after re-authentication", () => {
    const t0 = 1_000_000;
    expect(shouldRecordAdminIpDrift("admin-1", 500, "102.91.104.187", t0)).toBe(true);
    expect(shouldRecordAdminIpDrift("admin-1", 900, "102.91.104.187", t0 + MINUTE)).toBe(true);
  });

  it("re-reports the same address the next day", () => {
    const t0 = 1_000_000;
    expect(shouldRecordAdminIpDrift("admin-1", 500, "102.91.104.187", t0)).toBe(true);
    expect(shouldRecordAdminIpDrift("admin-1", 500, "102.91.104.187", t0 + 11 * HOUR)).toBe(false);
    expect(shouldRecordAdminIpDrift("admin-1", 500, "102.91.104.187", t0 + 13 * HOUR)).toBe(true);
  });

  it("keeps sessions and admins separate", () => {
    const t0 = 1_000_000;
    expect(shouldRecordAdminIpDrift("admin-1", 500, "102.91.104.187", t0)).toBe(true);
    expect(shouldRecordAdminIpDrift("admin-2", 500, "102.91.104.187", t0)).toBe(true);
  });
});

describe("the drift event is recorded, but no longer alerts by default", () => {
  it("defaults to low so a honoured rotation does not email", () => {
    expect(SEVERITY_MAP.admin_session_ip_drift).toBe("low");
  });

  it("still exists as an event type — it was quietened, not deleted", () => {
    expect(SEVERITY_MAP).toHaveProperty("admin_session_ip_drift");
  });

  const BRIDGE = fs.readFileSync(
    path.join(path.resolve(__dirname, ".."), "staff", "staffAdminBridge.ts"),
    "utf8",
  );
  const middleware = (() => {
    const at = BRIDGE.indexOf("session.cookieClaim.ipDrift");
    expect(at, "the ipDrift branch was not found").toBeGreaterThan(-1);
    return BRIDGE.slice(at, at + 3000);
  })();

  it("escalates to high only when the address left the network", () => {
    expect(middleware).toContain("sameAdminNetwork(issuedIp, observedIp)");
    expect(middleware).toContain('severity: routine ? "low" : "high"');
  });

  it("reports the address the session was actually judged against, not a spoofable header", () => {
    expect(middleware).toContain("const observedIp = req.ip");
    const call = middleware.slice(middleware.indexOf("logSecurityEvent("));
    expect(call.slice(0, 600)).not.toContain("getClientIp");
  });

  it("writes at most one row per address", () => {
    expect(middleware).toContain("shouldRecordAdminIpDrift(");
  });
});

describe("alerts for conditions that last days", () => {
  const HOUR = 60 * 60 * 1000;

  beforeEach(() => {
    __resetAlertCoalescingForTests();
  });

  it("emails once a day about a stuck Tier 2 upgrade, not once an hour", () => {
    const t0 = 1_700_000_000_000;
    let sent = 0;
    for (let hour = 0; hour < 24 * 5; hour++) {
      if (alertCoalescing("kyc_upgrade_stuck_pending", "user-1", t0 + hour * HOUR).send) sent++;
    }
    expect(sent).toBe(5);
  });

  it("emails once a day about a webhook secret that is not set", () => {
    const t0 = 1_700_000_000_000;
    let sent = 0;
    for (let i = 0; i < 720; i++) {
      if (alertCoalescing("webhook_secret_missing", null, t0 + i * 2 * 60_000).send) sent++;
    }
    expect(sent).toBe(1);
  });

  it("still reports how many occurrences were swallowed", () => {
    const t0 = 1_700_000_000_000;
    alertCoalescing("kyc_upgrade_stuck_pending", "user-1", t0);
    for (let hour = 1; hour < 24; hour++) {
      alertCoalescing("kyc_upgrade_stuck_pending", "user-1", t0 + hour * HOUR);
    }
    const next = alertCoalescing("kyc_upgrade_stuck_pending", "user-1", t0 + 25 * HOUR);
    expect(next.send).toBe(true);
    expect(next.suppressedSincePrevious).toBe(23);
  });

  it("does not slow down the events that genuinely repeat per request", () => {
    const t0 = 1_700_000_000_000;
    let sent = 0;
    for (let hour = 0; hour < 5; hour++) {
      if (alertCoalescing("webhook_signature_fail", null, t0 + hour * HOUR).send) sent++;
    }
    expect(sent).toBe(5);
  });

  it("keeps a real signature mismatch on the short window, unlike a missing secret", () => {
    const t0 = 1_700_000_000_000;
    const probe = alertCoalescing("webhook_signature_fail", null, t0).send;
    const probeAgain = alertCoalescing("webhook_signature_fail", null, t0 + 31 * 60_000).send;
    expect([probe, probeAgain]).toEqual([true, true]);

    __resetAlertCoalescingForTests();
    const gap = alertCoalescing("webhook_secret_missing", null, t0).send;
    const gapAgain = alertCoalescing("webhook_secret_missing", null, t0 + 31 * 60_000).send;
    expect([gap, gapAgain]).toEqual([true, false]);
  });
});
