import fs from "fs";
import path from "path";

import { describe, expect, it } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const SRC = path.resolve(__dirname, "..");
const reconciler = fs.readFileSync(path.join(SRC, "kycUpgradeReconciler.ts"), "utf8");

const candidateQuery = (() => {
  const start = reconciler.indexOf("async function listCandidatesFromDb");
  const end = reconciler.indexOf("\n}", reconciler.indexOf("`,", start));
  return reconciler.slice(start, end > start ? end : start + 4000);
})();

describe("a missing pending clock must not exclude the row", () => {
  it("treats an unknown start time as very old, not as unmatchable", () => {
    expect(candidateQuery).toMatch(/COALESCE\([^)]*identity_pending_since[^)]*updated_at[^)]*epoch/i);
    expect(candidateQuery).not.toMatch(/AND\s+u\.updated_at\s*<\s*\$/);
  });

  it("prefers the dedicated clock over the generic row-touch column", () => {
    const coalesce = candidateQuery.match(/COALESCE\(\s*u\.(\w+)/);
    expect(coalesce?.[1]).toBe("identity_pending_since");
  });
});

describe("only 9PSB accounts are polled against 9PSB", () => {
  it("filters virtual_accounts.provider", () => {
    expect(candidateQuery).toMatch(/va\.provider\s*=\s*'psb'/);
  });
});

describe("one row per customer", () => {
  it("deduplicates customers with several virtual accounts", () => {
    expect(candidateQuery).toMatch(/DISTINCT ON \(u\.id\)/);
  });

  it("still drains oldest-first after deduplicating", () => {
    const body = reconciler.slice(reconciler.indexOf("async function listCandidatesFromDb"));
    const sortAt = body.indexOf(".sort(");
    const sliceAt = body.indexOf(".slice(");
    expect(sortAt).toBeGreaterThan(-1);
    expect(sliceAt).toBeGreaterThan(sortAt);
  });
});

describe("the stuck-upgrade alert does not bury itself", () => {
  it("is throttled per customer", () => {
    expect(reconciler).toContain("STALE_ALERT_INTERVAL_MS");
    expect(reconciler).toMatch(/staleAlertDue\(/);
    const guard = reconciler.slice(reconciler.indexOf("if (pendingMs > STALE_PENDING_MS)"));
    expect(guard.slice(0, 400)).toMatch(/await staleAlertDue\(/);
  });

  it("reads the last alert from the database, not from memory", () => {
    const fn = reconciler.slice(reconciler.indexOf("async function staleAlertDue"));
    expect(fn.slice(0, 900)).toMatch(/security_events/);
  });

  it("alerts rather than staying silent if the throttle check itself fails", () => {
    const fn = reconciler.slice(reconciler.indexOf("async function staleAlertDue"));
    const body = fn.slice(0, 1200);
    expect(body).toMatch(/catch\s*\{[\s\S]*return true/);
  });
});

describe("the reconciler never completes an upgrade itself", () => {
  it("has no local grant path left in it at all", () => {
    const code = reconciler
      .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, " ")
      .replace(/^\s*\/\/.*$/gm, " ");
    expect(code).not.toContain("autocompleteTier2InSandbox");
    expect(code).not.toContain("SIMULATED");
    expect(code).not.toMatch(/kycTier:\s*(?:2|3|sql)/);
  });

  it("counts a pending upgrade as still pending rather than resolved", () => {
    const pendingAt = reconciler.indexOf("result.stillPending += 1");
    expect(pendingAt, "the pending branch moved").toBeGreaterThan(-1);
    const before = reconciler.slice(Math.max(0, pendingAt - 1200), pendingAt);
    expect(before).not.toMatch(/result\.resolved \+= 1/);
  });

  it("still lets a real approval or decline win, and still flags an unknown status", () => {
    const approvedAt = reconciler.indexOf('outcome === "approved"');
    const unrecognisedAt = reconciler.indexOf('outcome === "unrecognised"');
    const pendingAt = reconciler.indexOf("result.stillPending += 1");
    expect(approvedAt).toBeGreaterThan(-1);
    expect(unrecognisedAt).toBeGreaterThan(-1);
    expect(pendingAt).toBeGreaterThan(approvedAt);
    expect(pendingAt).toBeGreaterThan(unrecognisedAt);
  });
});

describe("an upgrade that concludes stops being polled", () => {
  it("clears the pending clock when the webhook applies an outcome", () => {
    const webhook = fs.readFileSync(path.join(SRC, "webhooks/handleInboundWebhook.ts"), "utf8");
    const grant = webhook.slice(webhook.indexOf('identityStatus: approved ? "VERIFIED"'));
    expect(grant.slice(0, 700)).toMatch(/identityPendingSince: null/);
  });

  it("sets the pending clock when an upgrade is submitted", () => {
    const routes = fs.readFileSync(path.join(SRC, "routes/routes.ts"), "utf8");
    const tier2Submit = routes.indexOf("recordUpgradeRequest({ accountNumber: upgradeVa.accountNumber");
    expect(tier2Submit, "the Tier 2 submit branch moved").toBeGreaterThan(-1);
    const block = routes.slice(tier2Submit, tier2Submit + 2000);
    expect(block).toMatch(/identityStatus: "PENDING"/);
    expect(block).toMatch(/identityPendingSince: new Date\(\)/);
  });

  it("grants nothing at submit time, and records that the provider was asked", () => {
    const routes = fs.readFileSync(path.join(SRC, "routes/routes.ts"), "utf8");
    const tier2Submit = routes.indexOf("recordUpgradeRequest({ accountNumber: upgradeVa.accountNumber");
    const block = routes.slice(tier2Submit, tier2Submit + 3000);
    expect(block).not.toMatch(/autocompleteTier2InSandbox\(/);
    expect(block).not.toMatch(/simulated: true/);
    expect(block).toMatch(/kycTier: user\.kycTier/);
    // `now` is the attempt timestamp also written into the identity submission snapshot, so the
    // later decision can be matched to exactly what was sent.
    expect(routes).toMatch(/recordUpgradeRequest\(\{ accountNumber: upgradeVa\.accountNumber, tier: "2", now: upgradeAttemptAt \}\)/);
  });
});
