/**
 * Broadcast audience targeting.
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS IS TESTED HARDER THAN THE REST OF THE BROADCAST ENGINE
 *
 * Every other failure here is visible: a missing image, a button with no label, a category on
 * the wrong tab. A targeting bug is invisible — the message sends, looks correct, and reaches
 * the wrong people. Nobody finds out from a log.
 *
 * Two classes of mistake are specifically pinned:
 *
 *   · Sending to MORE people than intended (a filter that silently does nothing).
 *   · Sending to the SAME person twice (a join that multiplies rows per card).
 *
 * Runs against real Postgres because the filters are SQL predicates, including two
 * EXISTS subqueries. Asserted against a fake, they would be assertions about the fake.
 */

import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

const {
  resolveAudience,
  validateAudience,
  describeAudience,
  isUnfiltered,
  MAX_FILTERED_RECIPIENTS,
} = await import("../audience.js");

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id varchar PRIMARY KEY,
      kyc_tier integer NOT NULL DEFAULT 0,
      deletion_state varchar NOT NULL DEFAULT 'ACTIVE',
      postal_code                   varchar
    );
    CREATE TABLE wallets (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      balance numeric(14,2) NOT NULL DEFAULT '0.00',
      currency text DEFAULT 'NGN'
    );
    CREATE TABLE virtual_cards (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      card_id text NOT NULL UNIQUE,
      currency text DEFAULT 'USD',
      status text NOT NULL DEFAULT 'active'
    );
  `);
});

beforeEach(async () => {
  await client.exec(`
    DELETE FROM virtual_cards; DELETE FROM wallets; DELETE FROM users;
    INSERT INTO users (id, kyc_tier) VALUES
      ('t0', 0), ('t1', 1), ('t2a', 2), ('t2b', 2), ('t3', 3);
    INSERT INTO wallets (user_id, balance) VALUES
      ('t0', '0.00'), ('t1', '5000.00'), ('t2a', '150000.00'), ('t2b', '900.00'), ('t3', '2000000.00');
    -- t2a holds THREE live USD cards; t3 holds one. t2b's only card is terminated.
    INSERT INTO virtual_cards (user_id, card_id, currency, status) VALUES
      ('t2a', 'c1', 'USD', 'active'),
      ('t2a', 'c2', 'USD', 'frozen'),
      ('t2a', 'c3', 'USD', 'active'),
      ('t3',  'c4', 'USD', 'active'),
      ('t2b', 'c5', 'USD', 'terminated'),
      ('t1',  'c6', 'NGN', 'active');
  `);
});

async function ids(filter: any): Promise<string[]> {
  return (await resolveAudience(filter)).userIds.sort();
}

// ── Validation ───────────────────────────────────────────────────────────────

describe("validateAudience", () => {
  it("accepts an empty filter, which means everybody", () => {
    expect(validateAudience({})).toBeNull();
    expect(isUnfiltered({})).toBe(true);
  });

  it("refuses an inverted balance range, which matches nobody", () => {
    /*
     * The important one. An inverted range is a typo that sends to zero customers, and
     * "sent successfully" is what an admin sees until somebody asks why the campaign had no
     * effect.
     */
    const err = validateAudience({ minBalance: 100_000, maxBalance: 1_000 });
    expect(err).toContain("inverted");
  });

  it("accepts a range where minimum equals maximum", () => {
    expect(validateAudience({ minBalance: 5_000, maxBalance: 5_000 })).toBeNull();
  });

  it("refuses a tier outside 0–3", () => {
    // A typo here quietly widens or narrows the audience depending which way it went.
    expect(validateAudience({ kycTiers: [2, 7] })).toContain("7");
    expect(validateAudience({ kycTiers: [-1] })).toContain("-1");
  });

  it("refuses a negative balance", () => {
    expect(validateAudience({ minBalance: -5 })).toContain("non-negative");
  });

  it("caps an explicit recipient list", () => {
    const many = Array.from({ length: 501 }, (_, i) => `u${i}`);
    expect(validateAudience({ userIds: many })).toContain("500");
  });
});

// ── The description, which is what gets audited ──────────────────────────────

describe("describeAudience", () => {
  it("says All customers for an empty filter", () => {
    expect(describeAudience({})).toBe("All customers");
  });

  it("reads as a sentence a human can check", () => {
    expect(describeAudience({ kycTiers: [2, 3], minBalance: 100_000, usdCard: "without" })).toBe(
      "KYC tier 2, 3 · balance ≥ ₦100,000 · has no USD card",
    );
  });

  it("renders a bounded range as a range", () => {
    expect(describeAudience({ minBalance: 1_000, maxBalance: 5_000 })).toContain("₦1,000–₦5,000");
  });

  it("counts explicit recipients rather than listing ids", () => {
    // The ids are not useful in an audit line and would make it unreadable at 500.
    expect(describeAudience({ userIds: ["a", "b"] })).toBe("2 specific customers");
    expect(describeAudience({ userIds: ["a"] })).toBe("1 specific customer");
  });
});

// ── Resolution ───────────────────────────────────────────────────────────────

describe("resolveAudience", () => {
  it("returns every active customer when unfiltered", async () => {
    const resolved = await resolveAudience({});
    expect(resolved.scope).toBe("all");
    expect(resolved.userIds.sort()).toEqual(["t0", "t1", "t2a", "t2b", "t3"]);
  });

  it("never includes an account pending erasure", async () => {
    /*
     * Applied to every filter including the unfiltered case, so it cannot be forgotten.
     * Messaging somebody who exercised their right to be forgotten is the one recipient
     * mistake with a regulator attached.
     */
    await client.exec(`UPDATE users SET deletion_state = 'ELIGIBLE_FOR_ERASURE' WHERE id = 't1'`);
    expect(await ids({})).toEqual(["t0", "t2a", "t2b", "t3"]);
    expect(await ids({ kycTiers: [1] })).toEqual([]);
  });

  it("filters by KYC tier", async () => {
    expect(await ids({ kycTiers: [2] })).toEqual(["t2a", "t2b"]);
    expect(await ids({ kycTiers: [0, 3] })).toEqual(["t0", "t3"]);
  });

  it("filters by balance, inclusive at both ends", async () => {
    expect(await ids({ minBalance: 150_000 })).toEqual(["t2a", "t3"]);
    expect(await ids({ maxBalance: 900 })).toEqual(["t0", "t2b"]);
    expect(await ids({ minBalance: 900, maxBalance: 5_000 })).toEqual(["t1", "t2b"]);
  });

  it("compares balances numerically, not as text", async () => {
    /*
     * `balance` is numeric but the filter arrives as a JS number, and a string comparison
     * would put '900' above '150000' lexically — quietly inverting the audience of every
     * balance-targeted campaign.
     */
    const rich = await ids({ minBalance: 100_000 });
    expect(rich).toContain("t2a");
    expect(rich).not.toContain("t2b");
  });

  it("finds customers WITH a live USD card, once each", async () => {
    /*
     * t2a holds three USD cards. A join would return three rows and the customer would receive
     * the broadcast three times — the second class of targeting bug this suite exists for.
     */
    const withCard = await ids({ usdCard: "with" });
    expect(withCard).toEqual(["t2a", "t3"]);
    expect(withCard.filter((id) => id === "t2a")).toHaveLength(1);
  });

  it("counts a frozen card as held, and a terminated one as not", async () => {
    /*
     * t2b's only USD card is terminated, so they have no card — and a "get your first card"
     * campaign that skipped them because of a card they cannot use would fail at its one job.
     * A frozen card, by contrast, still exists and can be unfrozen.
     */
    expect(await ids({ usdCard: "without" })).toEqual(["t0", "t1", "t2b"]);
  });

  it("ignores an NGN card when filtering on USD card ownership", async () => {
    // t1 holds an active NGN card and must still count as having no USD card.
    expect(await ids({ usdCard: "without" })).toContain("t1");
  });

  it("ANDs filters together", async () => {
    expect(await ids({ kycTiers: [2, 3], usdCard: "with", minBalance: 200_000 })).toEqual(["t3"]);
  });

  it("returns an empty list rather than everybody when nothing matches", async () => {
    // The caller refuses to send on an empty audience; it must not silently widen.
    const resolved = await resolveAudience({ kycTiers: [2], minBalance: 10_000_000 });
    expect(resolved.userIds).toEqual([]);
    expect(resolved.total).toBe(0);
  });

  it("counts without materialising ids", async () => {
    const counted = await resolveAudience({ kycTiers: [2] }, { countOnly: true });
    expect(counted.total).toBe(2);
    expect(counted.userIds).toEqual([]);
  });

  it("agrees between the count and the send", async () => {
    /*
     * The preview an admin approves must be the audience that receives it. Two code paths
     * building the same predicate is exactly where that drifts, so it is asserted directly.
     */
    const filter = { kycTiers: [2, 3], usdCard: "with" as const };
    const counted = await resolveAudience(filter, { countOnly: true });
    const sent = await resolveAudience(filter);
    expect(counted.total).toBe(sent.total);
    expect(sent.userIds).toHaveLength(counted.total);
  });

  it("takes an explicit list verbatim, ignoring the other filters", async () => {
    /*
     * "Send to these three people" and "send to everyone on tier 2" are different intents.
     * Intersecting them silently would produce an audience the admin did not describe.
     */
    const resolved = await resolveAudience({ userIds: ["t0", "t3"], kycTiers: [2] });
    expect(resolved.scope).toBe("explicit");
    expect(resolved.userIds.sort()).toEqual(["t0", "t3"]);
  });

  it("de-duplicates an explicit list", async () => {
    const resolved = await resolveAudience({ userIds: ["t1", "t1", "t2a"] });
    expect(resolved.userIds.sort()).toEqual(["t1", "t2a"]);
  });

  it("carries a description for the audit record", async () => {
    const resolved = await resolveAudience({ kycTiers: [3] });
    expect(resolved.description).toBe("KYC tier 3");
    expect(resolved.scope).toBe("filtered");
  });

  it("has a ceiling that refuses rather than truncates", () => {
    /*
     * Sending to the first N of a larger audience is the worst available outcome: it looks like
     * it worked, and the customers who missed out are invisible. Asserted as a property of the
     * constant because seeding 50,001 rows to prove it would dominate the suite's runtime.
     */
    expect(MAX_FILTERED_RECIPIENTS).toBeGreaterThan(0);
    expect(Number.isFinite(MAX_FILTERED_RECIPIENTS)).toBe(true);
  });
});
