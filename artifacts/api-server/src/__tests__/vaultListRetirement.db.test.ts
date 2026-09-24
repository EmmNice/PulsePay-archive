import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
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

const { storage } = await import("../storage");

const OWNER = "user-owner";
const NEIGHBOUR = "user-neighbour";

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE vault_savings (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      wallet_id integer NOT NULL DEFAULT 1,
      name text NOT NULL,
      target_amount numeric(10,2) NOT NULL DEFAULT 0,
      saved_amount numeric(10,2) NOT NULL DEFAULT 0,
      interest_rate numeric(5,2) NOT NULL DEFAULT 7.00,
      lock_until timestamp,
      is_locked boolean NOT NULL DEFAULT false,
      is_broken boolean NOT NULL DEFAULT false,
      is_completed boolean NOT NULL DEFAULT false,
      created_at timestamp DEFAULT now()
    );
    CREATE TABLE vault_payouts (
      id serial PRIMARY KEY,
      vault_id integer NOT NULL REFERENCES vault_savings(id),
      user_id varchar NOT NULL,
      wallet_id integer NOT NULL DEFAULT 1,
      vault_name text,
      gross_amount numeric(12,2) NOT NULL DEFAULT 0,
      penalty_amount numeric(12,2) NOT NULL DEFAULT 0,
      net_amount numeric(12,2) NOT NULL DEFAULT 0,
      status text NOT NULL DEFAULT 'pending',
      requested_at timestamp DEFAULT now(),
      available_at timestamp NOT NULL DEFAULT now(),
      credited_at timestamp,
      cancelled_at timestamp,
      cancelled_by text,
      failure_reason text,
      transaction_id integer
    );
  `);
});

beforeEach(async () => {
  await client.exec(`DELETE FROM vault_payouts; DELETE FROM vault_savings;`);
});

async function vault(opts: {
  user?: string;
  name: string;
  broken?: boolean;
  saved?: string;
}): Promise<number> {
  const res = await client.query<{ id: number }>(
    `INSERT INTO vault_savings (user_id, name, target_amount, saved_amount, is_broken)
     VALUES ($1, $2, 20000.00, $3, $4) RETURNING id`,
    [opts.user ?? OWNER, opts.name, opts.saved ?? "0.00", opts.broken ?? false],
  );
  return res.rows[0]!.id;
}

async function payout(vaultId: number, status: string, user = OWNER): Promise<void> {
  await client.query(
    `INSERT INTO vault_payouts (vault_id, user_id, vault_name, gross_amount, net_amount, status)
     VALUES ($1, $2, 'x', 5000.00, 4875.00, $3)`,
    [vaultId, user, status],
  );
}

const names = async (user = OWNER) => (await storage.getVaultSavings(user)).map((v) => v.name);

describe("what the customer is shown", () => {
  it("shows a live vault", async () => {
    await vault({ name: "live", saved: "5000.00" });
    expect(await names()).toEqual(["live"]);
  });

  it("HIDES a vault whose withdrawal has been credited — the reported bug", async () => {
    const id = await vault({ name: "spent", broken: true });
    await payout(id, "credited");
    expect(await names()).toEqual([]);
  });

  it("KEEPS a vault whose withdrawal is still pending", async () => {
    const id = await vault({ name: "withdrawing", broken: true });
    await payout(id, "pending");
    expect(await names()).toEqual(["withdrawing"]);
  });

  it("KEEPS a vault whose settlement failed", async () => {
    const id = await vault({ name: "stuck", broken: true });
    await payout(id, "failed");
    expect(await names()).toEqual(["stuck"]);
  });

  it("hides a legacy broken vault that has no payout row at all", async () => {
    await vault({ name: "legacy", broken: true });
    expect(await names()).toEqual([]);
  });

  it("shows a cancelled withdrawal's vault, because cancelling un-breaks it", async () => {
    const id = await vault({ name: "restored", saved: "5000.00", broken: false });
    await payout(id, "cancelled");
    expect(await names()).toEqual(["restored"]);
  });

  it("a pending payout on SOMEBODY ELSE'S vault does not resurrect this customer's", async () => {
    const mine = await vault({ name: "mine-spent", broken: true });
    await payout(mine, "credited");
    const theirs = await vault({ user: NEIGHBOUR, name: "theirs", broken: true });
    await payout(theirs, "pending", NEIGHBOUR);

    expect(await names(OWNER)).toEqual([]);
    expect(await names(NEIGHBOUR)).toEqual(["theirs"]);
  });

  it("never returns another customer's vaults", async () => {
    await vault({ name: "mine", saved: "100.00" });
    await vault({ user: NEIGHBOUR, name: "theirs", saved: "100.00" });
    expect(await names(OWNER)).toEqual(["mine"]);
  });

  it("retires the dead ones while keeping every live and in-flight one, in one list", async () => {
    const spent = await vault({ name: "spent", broken: true });
    await payout(spent, "credited");
    await vault({ name: "legacy-dead", broken: true });
    const pending = await vault({ name: "withdrawing", broken: true });
    await payout(pending, "pending");
    await vault({ name: "live", saved: "2500.00" });

    expect((await names()).sort()).toEqual(["live", "withdrawing"]);
  });
});
