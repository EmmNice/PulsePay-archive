import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

const { promoteDueNameChanges } = await import("../nameChangePromoter");

const NOW = new Date("2026-09-01T15:00:00.000Z");

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id text PRIMARY KEY,
      first_name text,
      middle_name text,
      last_name text,
      kyc_tier integer DEFAULT 0,
      pending_first_name text,
      pending_middle_name text,
      pending_last_name text,
      pending_name_effective_at timestamp,
      updated_at timestamp,
      postal_code                   varchar
    );
  `);
});

beforeEach(async () => {
  await client.exec(`DELETE FROM users;`);
});

afterAll(async () => {
  await client.close();
});

const arm = (id: string, effectiveAt: string) =>
  client.query(
    `INSERT INTO users (id, first_name, middle_name, last_name, kyc_tier,
       pending_first_name, pending_middle_name, pending_last_name, pending_name_effective_at)
     VALUES ($1, 'Ada', 'Ngozi', 'Obi', 2, 'Adaeze', NULL, 'Okafor', $2)`,
    [id, effectiveAt],
  );

const nameOf = async (id: string) => {
  const r: any = await client.query(
    `SELECT first_name, middle_name, last_name, pending_name_effective_at FROM users WHERE id = $1`,
    [id],
  );
  return r.rows[0];
};

describe("only due changes are applied", () => {
  it("applies one whose hour has passed", async () => {
    await arm("u1", "2026-09-01T14:00:00.000Z");
    const out = await promoteDueNameChanges({ db: testDb as any, now: NOW });
    expect(out.promoted).toBe(1);
    const row = await nameOf("u1");
    expect(row.first_name).toBe("Adaeze");
    expect(row.last_name).toBe("Okafor");
    expect(row.middle_name).toBeNull();
    expect(row.pending_name_effective_at).toBeNull();
  });

  it("leaves one that is not due yet completely untouched", async () => {
    await arm("u2", "2026-09-01T15:30:00.000Z");
    const out = await promoteDueNameChanges({ db: testDb as any, now: NOW });
    expect(out.promoted).toBe(0);
    const row = await nameOf("u2");
    expect(row.first_name).toBe("Ada");
    expect(row.pending_name_effective_at).not.toBeNull();
  });

  it("ignores users with no schedule at all", async () => {
    await client.exec(`INSERT INTO users (id, first_name, last_name) VALUES ('plain', 'Ada', 'Obi')`);
    const out = await promoteDueNameChanges({ db: testDb as any, now: NOW });
    expect(out).toEqual({ promoted: 0, cleared: 0 });
    expect((await nameOf("plain")).first_name).toBe("Ada");
  });

  it("a change that was due days ago still lands", async () => {
    await arm("late", "2026-08-25T10:00:00.000Z");
    const out = await promoteDueNameChanges({ db: testDb as any, now: NOW });
    expect(out.promoted).toBe(1);
    expect((await nameOf("late")).first_name).toBe("Adaeze");
  });
});

describe("the change is announced and re-synced only after it is written", () => {
  it("notifies with the new name and enqueues the card re-sync", async () => {
    await arm("u1", "2026-09-01T14:00:00.000Z");
    const notified: any[] = [];
    const resynced: any[] = [];
    await promoteDueNameChanges({
      db: testDb as any,
      now: NOW,
      notify: async (i) => {
        notified.push({ ...i, rowAtTheTime: (await nameOf(i.userId)).first_name });
      },
      resync: async (i) => {
        resynced.push({ ...i, rowAtTheTime: (await nameOf(i.userId)).first_name });
      },
    });

    expect(notified).toHaveLength(1);
    expect(notified[0].firstName).toBe("Adaeze");
    expect(notified[0].rowAtTheTime).toBe("Adaeze");
    expect(resynced).toHaveLength(1);
    expect(resynced[0].tier).toBe(2);
    expect(resynced[0].rowAtTheTime).toBe("Adaeze");
  });

  it("does not notify for a row it did not apply", async () => {
    await arm("u2", "2026-09-01T15:30:00.000Z");
    const notified: any[] = [];
    await promoteDueNameChanges({
      db: testDb as any,
      now: NOW,
      notify: (i) => void notified.push(i),
    });
    expect(notified).toHaveLength(0);
  });

  it("applies the name even if the re-sync throws", async () => {
    await arm("u1", "2026-09-01T14:00:00.000Z");
    await promoteDueNameChanges({
      db: testDb as any,
      now: NOW,
      resync: () => {
        throw new Error("queue down");
      },
    });
    expect((await nameOf("u1")).first_name).toBe("Adaeze");
  });
});

describe("one bad row does not stop the pass", () => {
  it("still applies the others when a callback throws for one customer", async () => {
    await arm("good1", "2026-09-01T14:00:00.000Z");
    await arm("bad", "2026-09-01T14:00:00.000Z");
    await arm("good2", "2026-09-01T14:00:00.000Z");

    const out = await promoteDueNameChanges({
      db: testDb as any,
      now: NOW,
      notify: ({ userId }) => {
        if (userId === "bad") throw new Error("notify exploded");
      },
    });

    expect((await nameOf("good1")).first_name).toBe("Adaeze");
    expect((await nameOf("good2")).first_name).toBe("Adaeze");
    expect((await nameOf("bad")).first_name).toBe("Adaeze");
    expect(out.promoted).toBe(3);
  });
});

describe("the wallet name is left to 9PSB", () => {
  it("does not write a locally composed name over the account-name-enquiry column", async () => {
    await client.exec(`
      CREATE TABLE IF NOT EXISTS virtual_accounts (
        id serial PRIMARY KEY,
        user_id text,
        account_reference text,
        account_name text,
        account_number text,
        bank_name text,
        all_accounts text,
        provider text,
        provider_tier text,
        provider_tier_checked_at timestamp,
        provider_upgrade_requested_tier text,
        provider_upgrade_requested_at timestamp
      );
    `);
    await client.exec(`DELETE FROM virtual_accounts;`);
    await arm("u1", "2026-09-01T14:00:00.000Z");
    await client.exec(`
      INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number, bank_name, provider)
      VALUES ('u1', 'ref-u1', 'PULSEPAY/OBI ADA', '1100090640', '9PSB', 'psb')
    `);

    const stale: string[] = [];
    const out = await promoteDueNameChanges({
      db: testDb as any,
      now: NOW,
      onStaleSurface: ({ surface }) => stale.push(surface),
    });

    expect(out.promoted).toBe(1);
    expect((await nameOf("u1")).first_name).toBe("Adaeze");
    const va: any = await client.query(`SELECT account_name FROM virtual_accounts WHERE user_id = 'u1'`);
    expect(va.rows[0].account_name).toBe("PULSEPAY/OBI ADA");
    expect(stale).toContain("virtual_accounts.account_name");
  });

  it("reports the embossed card name as stale too, which no write can fix", async () => {
    await arm("u1", "2026-09-01T14:00:00.000Z");
    const stale: string[] = [];
    await promoteDueNameChanges({
      db: testDb as any,
      now: NOW,
      onStaleSurface: ({ surface }) => stale.push(surface),
    });
    expect(stale).toContain("virtual_cards.name_on_card");
  });
});

describe("a corrupt schedule is cleared, not applied", () => {
  it("never writes an empty name onto a live account", async () => {
    await client.exec(`
      INSERT INTO users (id, first_name, last_name, pending_name_effective_at)
      VALUES ('corrupt', 'Ada', 'Obi', '2026-09-01T14:00:00.000Z')
    `);
    const corrupt: string[] = [];
    const out = await promoteDueNameChanges({
      db: testDb as any,
      now: NOW,
      onCorrupt: ({ userId }) => corrupt.push(userId),
    });

    expect(out).toEqual({ promoted: 0, cleared: 1 });
    expect(corrupt).toEqual(["corrupt"]);
    const row = await nameOf("corrupt");
    expect(row.first_name).toBe("Ada");
    expect(row.last_name).toBe("Obi");
    expect(row.pending_name_effective_at).toBeNull();
  });

  it("a second pass finds nothing left to do", async () => {
    await client.exec(`
      INSERT INTO users (id, first_name, last_name, pending_name_effective_at)
      VALUES ('corrupt', 'Ada', 'Obi', '2026-09-01T14:00:00.000Z')
    `);
    await promoteDueNameChanges({ db: testDb as any, now: NOW });
    const second = await promoteDueNameChanges({ db: testDb as any, now: NOW });
    expect(second).toEqual({ promoted: 0, cleared: 0 });
  });
});

describe("a newer schedule is not clobbered by an older pass", () => {
  it("skips the row when the effective time changed underneath it", async () => {
    await arm("racer", "2026-09-01T14:00:00.000Z");

    const staleRow = {
      id: "racer",
      kycTier: 2,
      pendingFirstName: "Adaeze",
      pendingMiddleName: null,
      pendingLastName: "Okafor",
      pendingNameEffectiveAt: new Date("2026-09-01T14:00:00.000Z"),
    };
    const stubbedSelect = {
      from: () => ({ where: () => ({ limit: async () => [staleRow] }) }),
    };
    const racingDb = new Proxy(testDb as any, {
      get(target, prop, receiver) {
        if (prop === "select") return () => stubbedSelect;
        return Reflect.get(target, prop, receiver);
      },
    });

    await client.query(
      `UPDATE users SET pending_first_name = 'Chidinma', pending_last_name = 'Eze',
         pending_name_effective_at = '2026-09-01T16:00:00.000Z' WHERE id = 'racer'`,
    );

    const notified: any[] = [];
    const out = await promoteDueNameChanges({
      db: racingDb,
      now: NOW,
      notify: (i) => void notified.push(i),
    });

    expect(out.promoted).toBe(0);
    expect(notified).toHaveLength(0);
    const row = await nameOf("racer");
    expect(row.first_name).toBe("Ada");
    expect(row.pending_name_effective_at).not.toBeNull();
    const still: any = await client.query(
      `SELECT pending_first_name FROM users WHERE id = 'racer'`,
    );
    expect(still.rows[0].pending_first_name).toBe("Chidinma");
  });

  it("the guard is on the effective time, so the newer change lands on its own schedule", async () => {
    await arm("racer", "2026-09-01T14:00:00.000Z");
    await client.query(
      `UPDATE users SET pending_first_name = 'Chidinma', pending_last_name = 'Eze',
         pending_name_effective_at = '2026-09-01T16:00:00.000Z' WHERE id = 'racer'`,
    );
    expect((await promoteDueNameChanges({ db: testDb as any, now: NOW })).promoted).toBe(0);
    const later = await promoteDueNameChanges({
      db: testDb as any,
      now: new Date("2026-09-01T16:00:00.000Z"),
    });
    expect(later.promoted).toBe(1);
    expect((await nameOf("racer")).first_name).toBe("Chidinma");
  });
});

describe("the pass is bounded", () => {
  it("handles a batch without falling over, and reports the count", async () => {
    for (let i = 0; i < 40; i += 1) {
      await arm(`bulk${i}`, "2026-09-01T14:00:00.000Z");
    }
    const out = await promoteDueNameChanges({ db: testDb as any, now: NOW });
    expect(out.promoted).toBe(40);
    expect((await nameOf("bulk39")).first_name).toBe("Adaeze");
  });
});
