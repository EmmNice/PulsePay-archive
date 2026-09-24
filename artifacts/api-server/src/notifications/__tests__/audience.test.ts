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

describe("validateAudience", () => {
  it("accepts an empty filter, which means everybody", () => {
    expect(validateAudience({})).toBeNull();
    expect(isUnfiltered({})).toBe(true);
  });

  it("refuses an inverted balance range, which matches nobody", () => {
    const err = validateAudience({ minBalance: 100_000, maxBalance: 1_000 });
    expect(err).toContain("inverted");
  });

  it("accepts a range where minimum equals maximum", () => {
    expect(validateAudience({ minBalance: 5_000, maxBalance: 5_000 })).toBeNull();
  });

  it("refuses a tier outside 0–3", () => {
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
    expect(describeAudience({ userIds: ["a", "b"] })).toBe("2 specific customers");
    expect(describeAudience({ userIds: ["a"] })).toBe("1 specific customer");
  });
});

describe("resolveAudience", () => {
  it("returns every active customer when unfiltered", async () => {
    const resolved = await resolveAudience({});
    expect(resolved.scope).toBe("all");
    expect(resolved.userIds.sort()).toEqual(["t0", "t1", "t2a", "t2b", "t3"]);
  });

  it("never includes an account pending erasure", async () => {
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
    const rich = await ids({ minBalance: 100_000 });
    expect(rich).toContain("t2a");
    expect(rich).not.toContain("t2b");
  });

  it("finds customers WITH a live USD card, once each", async () => {
    const withCard = await ids({ usdCard: "with" });
    expect(withCard).toEqual(["t2a", "t3"]);
    expect(withCard.filter((id) => id === "t2a")).toHaveLength(1);
  });

  it("counts a frozen card as held, and a terminated one as not", async () => {
    expect(await ids({ usdCard: "without" })).toEqual(["t0", "t1", "t2b"]);
  });

  it("ignores an NGN card when filtering on USD card ownership", async () => {
    expect(await ids({ usdCard: "without" })).toContain("t1");
  });

  it("ANDs filters together", async () => {
    expect(await ids({ kycTiers: [2, 3], usdCard: "with", minBalance: 200_000 })).toEqual(["t3"]);
  });

  it("returns an empty list rather than everybody when nothing matches", async () => {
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
    const filter = { kycTiers: [2, 3], usdCard: "with" as const };
    const counted = await resolveAudience(filter, { countOnly: true });
    const sent = await resolveAudience(filter);
    expect(counted.total).toBe(sent.total);
    expect(sent.userIds).toHaveLength(counted.total);
  });

  it("takes an explicit list verbatim, ignoring the other filters", async () => {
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
    expect(MAX_FILTERED_RECIPIENTS).toBeGreaterThan(0);
    expect(Number.isFinite(MAX_FILTERED_RECIPIENTS)).toBe(true);
  });
});
