/**
 * Which vaults a customer is shown, executed against real Postgres.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## The report
 *
 * "there is no delete of the previous vault customers made, it is compiling" — the Vault list
 * accumulated every vault the customer had ever emptied. Two rows reading "₦0.00 of ₦20,000.00 ·
 * Closed", each opening to a dead screen with no actions.
 *
 * `getVaultSavings` selected every row for the user with no filter, and nothing ever deletes or
 * archives one: `withdrawFromVault` only FLAGS the row (`isBroken = true`, `savedAmount = "0.00"`)
 * and settlement never touches `vault_savings` at all. So spent vaults were permanent.
 *
 * Not merely untidy — the Services tab renders `slice(0, 2)` of this list ordered by
 * `created_at`, so two long-dead vaults could occupy both visible slots and hide a vault the
 * customer was actually saving into.
 *
 * ## Why hidden rather than deleted
 *
 * `vault_payouts.vault_id` is a foreign key onto `vault_savings.id` with no `ON DELETE`, and a
 * settled withdrawal keeps that reference permanently — it is the audit trail of real money
 * reaching a wallet. A hard delete would either violate the constraint or require destroying that
 * record, and deleting the record of a completed money movement is not a thing a payments system
 * does for tidiness. `vault_payouts.vault_name` is already denormalised, so withdrawal history
 * still reads correctly with the vault row hidden.
 *
 * ## Why a DB test rather than a source assertion
 *
 * The filter is an `or(...)` containing a correlated `exists(...)` with an `inArray` inside it.
 * That is precisely the shape where a scoping term can bind to the wrong branch and still read
 * perfectly — the same reasoning as `cross-user-isolation.db.test.ts`. PGlite is real Postgres,
 * so the operator precedence here is the production one.
 */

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

/** Insert a vault and return its id. */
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
    /*
     * The money is in the wallet. The vault holds nothing and can do nothing, and this is the
     * row that used to sit in the list forever reading "Closed".
     */
    const id = await vault({ name: "spent", broken: true });
    await payout(id, "credited");
    expect(await names()).toEqual([]);
  });

  it("KEEPS a vault whose withdrawal is still pending", async () => {
    /*
     * The most important assertion in the file. This row is how the customer reaches "Cancel
     * withdrawal" during the 30-minute hold — hiding it would delete the cancellation window
     * from the UI, which is the entire purpose of the hold.
     */
    const id = await vault({ name: "withdrawing", broken: true });
    await payout(id, "pending");
    expect(await names()).toEqual(["withdrawing"]);
  });

  it("KEEPS a vault whose settlement failed", async () => {
    /*
     * The money is in neither the vault nor the wallet. A vault that quietly vanished in this
     * state would hide a stranded balance, so it stays where somebody will notice it.
     */
    const id = await vault({ name: "stuck", broken: true });
    await payout(id, "failed");
    expect(await names()).toEqual(["stuck"]);
  });

  it("hides a legacy broken vault that has no payout row at all", async () => {
    /*
     * Rows from before `vault_payouts` existed, when withdrawal credited the wallet inline.
     * They have no pending or failed payout, so they are correctly retired.
     */
    await vault({ name: "legacy", broken: true });
    expect(await names()).toEqual([]);
  });

  it("shows a cancelled withdrawal's vault, because cancelling un-breaks it", async () => {
    /*
     * `cancelVaultPayout` restores `saved_amount` and sets `is_broken = false`, so the row is
     * live again and matches the first branch — it does not depend on the payout status at all.
     */
    const id = await vault({ name: "restored", saved: "5000.00", broken: false });
    await payout(id, "cancelled");
    expect(await names()).toEqual(["restored"]);
  });

  it("a pending payout on SOMEBODY ELSE'S vault does not resurrect this customer's", async () => {
    /*
     * The `exists(...)` subquery is correlated on `vault_id` AND `user_id`. Without the second
     * term a neighbour's pending withdrawal could satisfy the subquery for an unrelated row.
     */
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
    /*
     * The end-to-end shape of the fix. Before it, all five were returned and the two the
     * customer cares about could be pushed out of the two visible slots on the Services tab.
     */
    const spent = await vault({ name: "spent", broken: true });
    await payout(spent, "credited");
    await vault({ name: "legacy-dead", broken: true });
    const pending = await vault({ name: "withdrawing", broken: true });
    await payout(pending, "pending");
    await vault({ name: "live", saved: "2500.00" });

    expect((await names()).sort()).toEqual(["live", "withdrawing"]);
  });
});
