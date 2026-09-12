/**
 * A legitimate administrator must not be able to alert-bomb their own inbox.
 *
 * ## The incident
 *
 * An operator using the admin console on a Nigerian mobile network received hundreds of
 * `admin_session_ip_drift` emails, every one marked HIGH. The cause was three separate
 * decisions compounding:
 *
 *   1. The event fired on EVERY admin API request whose source address differed from the
 *      one the session cookie was issued to. Carrier NAT reassigns a mobile operator's
 *      public address every few minutes, so for a mobile admin that is nearly every
 *      request.
 *   2. It was classified HIGH unconditionally — and `logSecurityEvent` emails every high
 *      or critical event.
 *   3. The alert channel had no coalescing whatsoever, so one recurring condition meant
 *      one email per occurrence.
 *
 * ## Why this is a security bug and not a papercut
 *
 * The alerting channel is a shared, rate-limited resource. A condition that floods it
 * exhausts the sending quota, and once exhausted NOTHING gets through — including the
 * events that would have mattered. It also trains the only person who reads these emails
 * to ignore them. Both effects make a real incident LESS likely to be noticed, so the
 * noise was a net reduction in security, not the cautious choice it looked like.
 *
 * And the alert was about a decision the system had already taken: under the default
 * binding mode the request is honoured regardless. An alert nobody can act on, about
 * something already permitted, should not be an alert.
 */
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

    // 400 further occurrences over the next 20 minutes — the shape of the incident.
    let sent = 0;
    for (let i = 1; i <= 400; i++) {
      if (alertCoalescing("admin_session_ip_drift", "admin-1", t0 + i * 3000).send) sent++;
    }
    expect(sent).toBe(0);
  });

  it("reports how many were suppressed, so the volume is never invisible", () => {
    /*
     * The thing that makes a coalesced channel trustworthy. An operator must never have
     * to wonder whether an alert stands for one occurrence or four hundred — that
     * ambiguity is worse than the noise it replaced.
     */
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
    /*
     * Coalescing must not let one noisy condition mask a different, real one. A flood of
     * drift events from one admin cannot suppress a `fraud_block` — or the same event for
     * a different account.
     */
    const t0 = 1_000_000;
    expect(alertCoalescing("admin_session_ip_drift", "admin-1", t0).send).toBe(true);
    expect(alertCoalescing("admin_session_ip_drift", "admin-1", t0 + MINUTE).send).toBe(false);

    expect(alertCoalescing("fraud_block", "admin-1", t0 + MINUTE).send).toBe(true);
    expect(alertCoalescing("admin_session_ip_drift", "admin-2", t0 + MINUTE).send).toBe(true);
  });

  it("does not key on IP or endpoint, which is what made the flood possible", () => {
    /*
     * Deliberately excluded. Carrier NAT changes the address every few minutes and an
     * admin browsing hits a different endpoint on every click, so including either would
     * make each occurrence look unique and email anyway — defeating the coalescing in
     * exactly the case it exists for.
     *
     * Asserted behaviourally: the same type and user coalesce, and there is no argument
     * through which a caller could vary the key.
     */
    const t0 = 1_000_000;
    expect(alertCoalescing("admin_session_ip_drift", "admin-1", t0).send).toBe(true);
    expect(alertCoalescing("admin_session_ip_drift", "admin-1", t0 + MINUTE).send).toBe(false);
    expect(alertCoalescing.length).toBeLessThanOrEqual(3);
  });

  it("is bounded, so provoked events cannot exhaust memory", () => {
    /*
     * The key contains a user id, which is attacker-influenced. Without a cap, anyone able
     * to provoke a high-severity event while varying the account would grow this map until
     * the process died — turning an alerting improvement into a denial of service.
     */
    const t0 = 1_000_000;
    for (let i = 0; i < 3000; i++) {
      alertCoalescing("admin_forbidden", `user-${i}`, t0 + i);
    }
    // Eviction is only observable through behaviour: an evicted key emails again.
    // The point of the assertion is that the process is still alive and responsive here.
    expect(alertCoalescing("admin_forbidden", "user-0", t0 + 3001).send).toBe(true);
  });
});

describe("carrier rotation is told apart from a real network change", () => {
  it("treats a different address on the same /16 as routine", () => {
    // The addresses from the incident: MTN Nigeria reassigning within its own pool.
    expect(sameAdminNetwork("102.91.104.187", "102.91.98.12")).toBe(true);
    expect(sameAdminNetwork("102.91.104.187", "102.91.104.187")).toBe(true);
  });

  it("treats a move to another network as NOT routine", () => {
    expect(sameAdminNetwork("102.91.104.187", "197.210.55.4")).toBe(false);
    expect(sameAdminNetwork("102.91.104.187", "8.8.8.8")).toBe(false);
  });

  it("unwraps IPv4-mapped IPv6, which Express reports on a dual-stack listener", () => {
    /*
     * `::ffff:102.91.104.187` and `102.91.104.187` are the same address. Comparing the two
     * forms as strings would call every rotation a network change and reproduce the flood.
     */
    expect(sameAdminNetwork("::ffff:102.91.104.187", "102.91.98.12")).toBe(true);
    expect(sameAdminNetwork("::ffff:102.91.104.187", "::ffff:102.91.98.12")).toBe(true);
  });

  it("compares IPv6 on the first two hextets, handling :: elision", () => {
    expect(sameAdminNetwork("2001:db8:1234::1", "2001:db8:9999::2")).toBe(true);
    expect(sameAdminNetwork("2001:db8::1", "2001:db9::1")).toBe(false);
    // Leading zeros are equivalent, not different networks.
    expect(sameAdminNetwork("2001:0db8::1", "2001:db8:5::9")).toBe(true);
    // An elision at the START must not shift which groups are compared.
    expect(sameAdminNetwork("::1", "2001:db8::1")).toBe(false);
  });

  it("treats a change of address family as a real change", () => {
    // Never carrier rotation of one connection — it is a different path to us.
    expect(sameAdminNetwork("102.91.104.187", "2001:db8::1")).toBe(false);
  });

  it("refuses to call an unknown address routine", () => {
    // Fails towards reporting. An empty or missing address is not evidence of anything,
    // and silently classifying it as routine would hide the case worth seeing.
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
    /*
     * What an investigator asks is "which addresses has this session been used from", and
     * that is a set. Suppressing repeats does not make the set less complete; writing the
     * same row fifty times does not make it more so.
     */
    const t0 = 1_000_000;
    expect(shouldRecordAdminIpDrift("admin-1", 500, "102.91.104.187", t0)).toBe(true);
    expect(shouldRecordAdminIpDrift("admin-1", 500, "102.91.98.12", t0 + MINUTE)).toBe(true);
    expect(shouldRecordAdminIpDrift("admin-1", 500, "102.91.104.187", t0 + 2 * MINUTE)).toBe(false);
  });

  it("re-reports addresses for a NEW session after re-authentication", () => {
    /*
     * `verifiedAt` changes when two-factor is completed again, so a fresh session does not
     * inherit the previous one's suppression. That is the behaviour worth having: "this
     * new session was used from an unexpected address" is exactly the fact to capture.
     */
    const t0 = 1_000_000;
    expect(shouldRecordAdminIpDrift("admin-1", 500, "102.91.104.187", t0)).toBe(true);
    expect(shouldRecordAdminIpDrift("admin-1", 900, "102.91.104.187", t0 + MINUTE)).toBe(true);
  });

  it("re-reports the same address the next day", () => {
    // "Used from here today" is a different fact from "used from here last week".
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
    // The record is what "which addresses has this session been used from" needs. Removing
    // the event would have solved the noise by discarding the evidence.
    expect(SEVERITY_MAP).toHaveProperty("admin_session_ip_drift");
  });

  // The IP-drift handling moved into the staff→admin-console bridge with the cutover.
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
    /*
     * `getClientIp` returns the LEFT-MOST `X-Forwarded-For` entry, which is whatever the
     * caller sent — the proxy appends, it does not replace. The binding check compares
     * `req.ip`, derived by Express through the trusted proxy depth. Reporting the former
     * meant an investigation would read a field the suspect could choose.
     */
    expect(middleware).toContain("const observedIp = req.ip");
    const call = middleware.slice(middleware.indexOf("logSecurityEvent("));
    expect(call.slice(0, 600)).not.toContain("getClientIp");
  });

  it("writes at most one row per address", () => {
    expect(middleware).toContain("shouldRecordAdminIpDrift(");
  });
});


// ── Conditions that outlast the default window ───────────────────────────────

/**
 * The default 30-minute window is tuned for something that repeats per REQUEST. It is the
 * wrong number for a state that persists for days and is re-detected on a schedule, and
 * getting that wrong exhausted a real deployment's monthly email quota.
 *
 * Two sources did it. `cron:kyc-upgrade-reconcile` runs hourly and re-detects the same stuck
 * Tier 2 upgrade every run — an upgrade pending five days emailed about one account roughly
 * 120 times. And a Swerv webhook rejected for a missing secret emailed on every provider
 * retry. A saturated alert channel is worse than none: it drops the alert that mattered and
 * teaches the reader to ignore the rest.
 */
describe("alerts for conditions that last days", () => {
  const HOUR = 60 * 60 * 1000;

  beforeEach(() => {
    __resetAlertCoalescingForTests();
  });

  it("emails once a day about a stuck Tier 2 upgrade, not once an hour", () => {
    const t0 = 1_700_000_000_000;
    let sent = 0;
    // The reconciler's real cadence, for five days — the duration in the reported alert.
    for (let hour = 0; hour < 24 * 5; hour++) {
      if (alertCoalescing("kyc_upgrade_stuck_pending", "user-1", t0 + hour * HOUR).send) sent++;
    }
    // Five daily emails, not 120.
    expect(sent).toBe(5);
  });

  it("emails once a day about a webhook secret that is not set", () => {
    const t0 = 1_700_000_000_000;
    let sent = 0;
    // A provider retrying every two minutes for a day.
    for (let i = 0; i < 720; i++) {
      if (alertCoalescing("webhook_secret_missing", null, t0 + i * 2 * 60_000).send) sent++;
    }
    expect(sent).toBe(1);
  });

  it("still reports how many occurrences were swallowed", () => {
    // The volume must never become invisible — that is the difference between coalescing
    // and dropping.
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
    /*
     * The override is per type, deliberately. Widening the DEFAULT window would have been
     * the easy fix and would have delayed a real incident — a burst of failed logins or a
     * fraud block needs to be readable within the half hour.
     */
    const t0 = 1_700_000_000_000;
    let sent = 0;
    for (let hour = 0; hour < 5; hour++) {
      if (alertCoalescing("webhook_signature_fail", null, t0 + hour * HOUR).send) sent++;
    }
    // One per hour, because the default window is 30 minutes.
    expect(sent).toBe(5);
  });

  it("keeps a real signature mismatch on the short window, unlike a missing secret", () => {
    /*
     * The pair that must not be conflated. A wrong secret is what a probe looks like and
     * wants a prompt alert; an unset one is an operations task. They were the same event
     * type, so making the noisy case quiet would have blunted the probe alert too.
     */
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
