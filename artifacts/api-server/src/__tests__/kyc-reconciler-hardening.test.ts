/**
 * The reconciler defects found while investigating a customer stuck since 25 August.
 *
 * The headline finding was that the reconciler was working — it polled 9PSB hourly and
 * raised the alarm 81 times; 9PSB simply never decided. But reading it closely against
 * production data turned up four ways a DIFFERENT customer could be stranded without
 * anybody being told, and one way the alarm itself defeats its own purpose.
 *
 * These are asserted against the query text because the alternative is a live Postgres
 * with a seeded users table, and the properties being protected are properties of the SQL:
 * which rows it selects, and which it silently drops.
 */
import fs from "fs";
import path from "path";

import { describe, expect, it } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const SRC = path.resolve(__dirname, "..");
const reconciler = fs.readFileSync(path.join(SRC, "kycUpgradeReconciler.ts"), "utf8");

/** The candidate query, isolated so assertions cannot pass on unrelated code. */
const candidateQuery = (() => {
  const start = reconciler.indexOf("async function listCandidatesFromDb");
  const end = reconciler.indexOf("\n}", reconciler.indexOf("`,", start));
  return reconciler.slice(start, end > start ? end : start + 4000);
})();

describe("a missing pending clock must not exclude the row", () => {
  it("treats an unknown start time as very old, not as unmatchable", () => {
    /*
     * THE BUG.
     *
     * The filter was `updated_at < cutoff`, and `updated_at` is nullable. A comparison
     * with NULL is unknown, not false, so those rows never matched — the upgrade became
     * permanently unreconcilable with nothing anywhere to indicate it.
     *
     * COALESCE to the epoch makes an unknown start date the OLDEST possible, so the row is
     * polled first rather than never. That direction is deliberate: being polled early
     * costs one provider call, being excluded costs the customer their upgrade.
     */
    expect(candidateQuery).toMatch(/COALESCE\([^)]*identity_pending_since[^)]*updated_at[^)]*epoch/i);
    // The bare comparison must be gone, or the NULL hole is still open.
    expect(candidateQuery).not.toMatch(/AND\s+u\.updated_at\s*<\s*\$/);
  });

  it("prefers the dedicated clock over the generic row-touch column", () => {
    // `updated_at` is written by dozens of unrelated updates. Using it as the pending
    // clock meant any touch both deferred the 30-minute poll cutoff and reset the
    // 72-hour stale alert, so a customer could be neither polled nor reported.
    const coalesce = candidateQuery.match(/COALESCE\(\s*u\.(\w+)/);
    expect(coalesce?.[1]).toBe("identity_pending_since");
  });
});

describe("only 9PSB accounts are polled against 9PSB", () => {
  it("filters virtual_accounts.provider", () => {
    /*
     * `provider` is 'psb' or 'legacy'. Legacy rows are Monnify/Wema account numbers, and
     * `upgrade_status` was being called on them against 9PSB every hour — a guaranteed
     * envelope error per customer per pass, forever, burying real failures.
     */
    expect(candidateQuery).toMatch(/va\.provider\s*=\s*'psb'/);
  });
});

describe("one row per customer", () => {
  it("deduplicates customers with several virtual accounts", () => {
    // Otherwise one customer consumes several of the 25 slots per pass and is polled
    // several times, while others wait.
    expect(candidateQuery).toMatch(/DISTINCT ON \(u\.id\)/);
  });

  it("still drains oldest-first after deduplicating", () => {
    /*
     * DISTINCT ON dictates its own ORDER BY — the distinct key must lead — so the queue
     * order cannot also live in the SQL. It is applied in TypeScript instead, and the cap
     * must come after the sort or the batch is an arbitrary 25 rather than the 25
     * longest-waiting.
     */
    const body = reconciler.slice(reconciler.indexOf("async function listCandidatesFromDb"));
    const sortAt = body.indexOf(".sort(");
    const sliceAt = body.indexOf(".slice(");
    expect(sortAt).toBeGreaterThan(-1);
    expect(sliceAt).toBeGreaterThan(sortAt);
  });
});

describe("the stuck-upgrade alert does not bury itself", () => {
  it("is throttled per customer", () => {
    /*
     * One customer waiting a week produced 81 identical high-severity events, because the
     * alert fired on every hourly pass. That is a quieter alarm, not a louder one: the
     * next genuinely new problem arrives underneath eighty copies of a known one.
     */
    expect(reconciler).toContain("STALE_ALERT_INTERVAL_MS");
    expect(reconciler).toMatch(/staleAlertDue\(/);
    const guard = reconciler.slice(reconciler.indexOf("if (pendingMs > STALE_PENDING_MS)"));
    expect(guard.slice(0, 400)).toMatch(/await staleAlertDue\(/);
  });

  it("reads the last alert from the database, not from memory", () => {
    // An in-memory guard is reset by every deploy, which would let the spam back in one
    // release later.
    const fn = reconciler.slice(reconciler.indexOf("async function staleAlertDue"));
    expect(fn.slice(0, 900)).toMatch(/security_events/);
  });

  it("alerts rather than staying silent if the throttle check itself fails", () => {
    // A missed warning about a stranded customer is worse than a duplicate one.
    const fn = reconciler.slice(reconciler.indexOf("async function staleAlertDue"));
    const body = fn.slice(0, 1200);
    expect(body).toMatch(/catch\s*\{[\s\S]*return true/);
  });
});

describe("the sandbox completion is wired in, and only where it belongs", () => {
  it("runs on a pending outcome, after the terminal branches", () => {
    /*
     * Order matters. A real approval or decline from 9PSB must always win over the
     * sandbox shortcut — the shortcut exists only for the case where there is genuinely
     * no outcome to wait for.
     */
    const approvedAt = reconciler.indexOf('outcome === "approved"');
    // The CALL, not the import at the top of the file.
    const autocompleteAt = reconciler.indexOf("if (await autocompleteTier2InSandbox(");
    expect(approvedAt, "the terminal-outcome branch moved").toBeGreaterThan(-1);
    expect(autocompleteAt, "the sandbox completion call is missing").toBeGreaterThan(-1);
    expect(autocompleteAt).toBeGreaterThan(approvedAt);

    // And after the unrecognised branch too: a status nobody has taught us must still
    // raise its alarm rather than be quietly resolved by the shortcut.
    const unrecognisedAt = reconciler.indexOf('outcome === "unrecognised"');
    expect(unrecognisedAt).toBeGreaterThan(-1);
    expect(autocompleteAt).toBeGreaterThan(unrecognisedAt);
  });

  it("counts a sandbox completion as resolved and stops processing that candidate", () => {
    const block = reconciler.slice(reconciler.indexOf("if (await autocompleteTier2InSandbox("));
    expect(block.slice(0, 400)).toMatch(/result\.resolved \+= 1/);
    // Without the continue it would fall through and also be counted still-pending.
    expect(block.slice(0, 400)).toMatch(/continue;/);
  });
});

describe("an upgrade that concludes stops being polled", () => {
  it("clears the pending clock when the webhook applies an outcome", () => {
    /*
     * Left set, a concluded upgrade stays in the candidate set and 9PSB is asked about it
     * hourly forever. Cleared on BOTH outcomes — a decline ends the upgrade just as
     * definitively as an approval.
     */
    const webhook = fs.readFileSync(path.join(SRC, "webhooks/handleInboundWebhook.ts"), "utf8");
    const grant = webhook.slice(webhook.indexOf('identityStatus: approved ? "VERIFIED"'));
    expect(grant.slice(0, 700)).toMatch(/identityPendingSince: null/);
  });

  it("sets the pending clock when an upgrade is submitted", () => {
    /*
     * Anchored on the Tier 2 PENDING write specifically. `identityStatus: "PENDING"` also
     * appears in the Tier 1 identity-session helper, which is a different flow with no
     * upgrade in flight — and which is itself one of the writers that can overwrite this
     * marker.
     */
    const routes = fs.readFileSync(path.join(SRC, "routes/routes.ts"), "utf8");
    const tier2Submit = routes.indexOf("PENDING — accepted for review");
    expect(tier2Submit, "the Tier 2 submit branch moved").toBeGreaterThan(-1);
    const block = routes.slice(tier2Submit, tier2Submit + 2000);
    expect(block).toMatch(/identityStatus: "PENDING"/);
    expect(block).toMatch(/identityPendingSince: new Date\(\)/);
  });

  it("attempts sandbox completion at submit time, so Tier 2 lands like Tier 1", () => {
    /*
     * Doing this only in the hourly reconciler would technically be automatic but would
     * leave the customer watching "Under review" for up to an hour for a pass that has
     * nothing new to learn. Tier 1 grants in-request; this makes Tier 2 match.
     */
    const routes = fs.readFileSync(path.join(SRC, "routes/routes.ts"), "utf8");
    const tier2Submit = routes.indexOf("PENDING — accepted for review");
    const block = routes.slice(tier2Submit, tier2Submit + 3000);
    expect(block).toMatch(/autocompleteTier2InSandbox\(/);
    expect(block).toMatch(/trigger: "submit"/);
    // A sandbox grant must be labelled as such in the response, so it is never mistaken
    // for a real 9PSB review by a reader or by a test.
    expect(block).toMatch(/simulated: true/);
  });
});
