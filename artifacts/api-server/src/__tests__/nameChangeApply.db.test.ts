/**
 * Applying an approved name change, against a real query planner.
 *
 * The pure parts (`applyNamePatch`, `allAccountsWithName`) do not need a database. What does
 * is everything the bug was actually made of: that BOTH renderings of the wallet name move
 * together, that only the confirmed wallet is touched, that a legacy row belonging to the
 * same customer is left alone, and that the card re-sync cannot observe the old name.
 */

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

const { applyNameChangeNow, mirrorWalletName, allAccountsWithName, applyNamePatch } = await import(
  "../nameChangeApply"
);

const GODSON = { firstName: "Godson", middleName: null, lastName: "Chukwuemeka" };

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id text PRIMARY KEY,
      first_name text,
      middle_name text,
      last_name text,
      kyc_tier integer DEFAULT 0,
      allow_name_edit boolean DEFAULT false,
      date_of_birth_encrypted text,
      pending_first_name text,
      pending_middle_name text,
      pending_last_name text,
      pending_name_effective_at timestamp,
      updated_at timestamp,
      postal_code varchar
    );
    CREATE TABLE virtual_accounts (
      id serial PRIMARY KEY,
      user_id text,
      account_reference text,
      account_name text,
      account_number text,
      bank_name text,
      bank_code text,
      all_accounts text,
      contract_code text,
      currency_code text,
      is_active boolean DEFAULT true,
      provider text,
      provider_tier text,
      provider_tier_checked_at timestamp,
      provider_upgrade_requested_tier text,
      provider_upgrade_requested_at timestamp,
      created_at timestamp
    );
  `);
});

beforeEach(async () => {
  await client.exec(`DELETE FROM users; DELETE FROM virtual_accounts;`);
  /* The real row, as it stands in production: the provisioning fallback string in the column
   * and 9PSB's own value in the blob — the two already disagreeing. */
  await client.exec(`
    INSERT INTO users (id, first_name, last_name, kyc_tier, allow_name_edit)
    VALUES ('u1', 'Fan', 'Base', 3, true);
    INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number, bank_name, provider, all_accounts)
    VALUES ('u1', 'ref-u1', 'PP / Base Fan', '1100090640', '9PSB', 'psb',
      '[{"accountNumber":"1100090640","bankName":"9PSB","bankCode":"120001","accountName":"PULSEPAY/BASE FAN"}]');
  `);
});

afterAll(async () => {
  await client.close();
});

const userRow = async (id = "u1") => {
  const r: any = await client.query(
    `SELECT first_name, middle_name, last_name, allow_name_edit, pending_name_effective_at
       FROM users WHERE id = $1`,
    [id],
  );
  return r.rows[0];
};

const walletRow = async (accountNumber = "1100090640") => {
  const r: any = await client.query(
    `SELECT account_name, all_accounts FROM virtual_accounts WHERE account_number = $1`,
    [accountNumber],
  );
  return r.rows[0];
};

describe("both renderings of the wallet name move together", () => {
  it("mirrors 9PSB's exact string into the column AND the blob", async () => {
    /*
     * The condition that hid the original bug: the blob held the provider's name while the
     * column every screen reads held ours. Fixing one and not the other would leave the same
     * class of disagreement in place.
     */
    const out = await mirrorWalletName({
      accountNumber: "1100090640",
      heldName: "PULSEPAY/CHUKWUEMEKA GODSON",
      db: testDb as any,
    });
    expect(out).toEqual({ columnUpdated: true, blobUpdated: true });

    const row = await walletRow();
    expect(row.account_name).toBe("PULSEPAY/CHUKWUEMEKA GODSON");
    expect(JSON.parse(row.all_accounts)[0].accountName).toBe("PULSEPAY/CHUKWUEMEKA GODSON");
  });

  it("preserves the other fields in the blob rather than rebuilding it", async () => {
    await mirrorWalletName({
      accountNumber: "1100090640",
      heldName: "PULSEPAY/CHUKWUEMEKA GODSON",
      db: testDb as any,
    });
    const entry = JSON.parse((await walletRow()).all_accounts)[0];
    expect(entry.bankCode).toBe("120001");
    expect(entry.bankName).toBe("9PSB");
    expect(entry.accountNumber).toBe("1100090640");
  });

  it("does nothing when the name already matches", async () => {
    await client.exec(
      `UPDATE virtual_accounts SET account_name = 'PULSEPAY/BASE FAN' WHERE account_number = '1100090640'`,
    );
    const out = await mirrorWalletName({
      accountNumber: "1100090640",
      heldName: "PULSEPAY/BASE FAN",
      db: testDb as any,
    });
    expect(out).toEqual({ columnUpdated: false, blobUpdated: false });
  });

  it("ignores an unknown account number instead of updating everything", async () => {
    const out = await mirrorWalletName({
      accountNumber: "9999999999",
      heldName: "PULSEPAY/SOMEBODY ELSE",
      db: testDb as any,
    });
    expect(out).toEqual({ columnUpdated: false, blobUpdated: false });
    expect((await walletRow()).account_name).toBe("PP / Base Fan");
  });

  it("refuses to write an empty name", async () => {
    // `account_name` is NOT NULL and is rendered on the funding screen.
    const out = await mirrorWalletName({ accountNumber: "1100090640", heldName: "   ", db: testDb as any });
    expect(out).toEqual({ columnUpdated: false, blobUpdated: false });
    expect((await walletRow()).account_name).toBe("PP / Base Fan");
  });
});

describe("only the confirmed wallet is touched", () => {
  it("leaves a legacy row belonging to the same customer alone", async () => {
    /*
     * The previous version updated every virtual_accounts row for the user. A 9PSB
     * confirmation would then rewrite the name on a retired legacy account that 9PSB have
     * never heard of — and those rows are kept deliberately, as evidence of what an account
     * was called at the time money moved through it.
     */
    await client.exec(`
      INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number, bank_name, provider)
      VALUES ('u1', 'ref-legacy', 'PP / Base Fan', '1003224691', 'Wema bank', 'legacy')
    `);
    await mirrorWalletName({
      accountNumber: "1100090640",
      heldName: "PULSEPAY/CHUKWUEMEKA GODSON",
      db: testDb as any,
    });
    expect((await walletRow("1003224691")).account_name).toBe("PP / Base Fan");
  });
});

describe("applyNameChangeNow", () => {
  it("writes the name and the extra patch in one statement", async () => {
    await applyNameChangeNow(
      {
        userId: "u1",
        name: GODSON,
        kycTier: 3,
        providerHeldName: "PULSEPAY/CHUKWUEMEKA GODSON",
        accountNumber: "1100090640",
        extraPatch: { allowNameEdit: false },
      },
      { db: testDb as any },
    );
    const row = await userRow();
    expect(row.first_name).toBe("Godson");
    expect(row.last_name).toBe("Chukwuemeka");
    // The one-time grant is spent by the same write that used it.
    expect(row.allow_name_edit).toBe(false);
    expect((await walletRow()).account_name).toBe("PULSEPAY/CHUKWUEMEKA GODSON");
  });

  it("clears any pending self-serve change so it cannot land later and overwrite this", async () => {
    /*
     * An approval can arrive on a row that already has a delayed change armed. Left armed, the
     * older intention would be promoted an hour later and silently replace the reviewed name.
     */
    await client.exec(`
      UPDATE users SET pending_first_name = 'Stale', pending_last_name = 'Name',
        pending_name_effective_at = '2026-09-01T16:00:00.000Z' WHERE id = 'u1'
    `);
    await applyNameChangeNow(
      { userId: "u1", name: GODSON, kycTier: 3, providerHeldName: "PULSEPAY/CHUKWUEMEKA GODSON", accountNumber: "1100090640" },
      { db: testDb as any },
    );
    expect((await userRow()).pending_name_effective_at).toBeNull();
  });

  it("enqueues the card re-sync only after the name is written", async () => {
    /*
     * The ordering trap that moved this out of the approval handler once before:
     * `enqueueCardKycSync` reads the `users` row later, in a worker. Enqueued before the write
     * it pushes the OLD name to the issuer and then considers itself done, with nothing to
     * correct it afterwards. The callback reads the row back to prove what it would have seen.
     */
    const seen: any[] = [];
    await applyNameChangeNow(
      { userId: "u1", name: GODSON, kycTier: 3, providerHeldName: "PULSEPAY/CHUKWUEMEKA GODSON", accountNumber: "1100090640" },
      {
        db: testDb as any,
        resync: async (i) => {
          seen.push({ ...i, nameAtTheTime: (await userRow()).first_name });
        },
      },
    );
    expect(seen).toEqual([{ userId: "u1", tier: 3, nameAtTheTime: "Godson" }]);
  });

  it("applies the name but reports the wallet as stale when nothing was confirmed", async () => {
    /*
     * The override case, and the no-9PSB-wallet case. The customer's name is still what they
     * are called, but the bank has not agreed to anything — so the column keeps answering with
     * the name payers will actually see, and the divergence is reported.
     */
    const stale: string[] = [];
    await applyNameChangeNow(
      { userId: "u1", name: GODSON, kycTier: 3, providerHeldName: null, accountNumber: "1100090640" },
      { db: testDb as any, onStaleSurface: ({ surface }) => stale.push(surface) },
    );
    expect((await userRow()).first_name).toBe("Godson");
    expect((await walletRow()).account_name).toBe("PP / Base Fan");
    expect(stale).toContain("virtual_accounts.account_name");
    expect(stale).toContain("virtual_cards.name_on_card");
  });
});

describe("allAccountsWithName", () => {
  const BLOB = '[{"accountNumber":"1100090640","accountName":"PULSEPAY/BASE FAN","bankCode":"120001"}]';

  it("replaces the matching account's name and nothing else", () => {
    const out = allAccountsWithName(BLOB, "1100090640", "PULSEPAY/CHUKWUEMEKA GODSON");
    expect(JSON.parse(out!)).toEqual([
      { accountNumber: "1100090640", accountName: "PULSEPAY/CHUKWUEMEKA GODSON", bankCode: "120001" },
    ]);
  });

  it("returns null when there is nothing to change, so no UPDATE is issued", () => {
    expect(allAccountsWithName(BLOB, "1100090640", "PULSEPAY/BASE FAN")).toBeNull();
    expect(allAccountsWithName(BLOB, "9999999999", "PULSEPAY/OTHER")).toBeNull();
    expect(allAccountsWithName(null, "1100090640", "X")).toBeNull();
    expect(allAccountsWithName("", "1100090640", "X")).toBeNull();
  });

  it("leaves data it does not understand alone rather than rebuilding it", () => {
    /*
     * The blob is legacy-shaped on older rows — the Monnify era wrote several collection banks
     * into it. Replacing it with a freshly built array here would discard data this function
     * has no way to reconstruct.
     */
    expect(allAccountsWithName("not json", "1100090640", "X")).toBeNull();
    expect(allAccountsWithName('{"not":"an array"}', "1100090640", "X")).toBeNull();
    expect(allAccountsWithName("[null,3]", "1100090640", "X")).toBeNull();
  });

  it("only touches the matching entry in a multi-account blob", () => {
    const multi =
      '[{"accountNumber":"111","accountName":"A"},{"accountNumber":"222","accountName":"B"}]';
    const out = JSON.parse(allAccountsWithName(multi, "222", "NEW")!);
    expect(out[0].accountName).toBe("A");
    expect(out[1].accountName).toBe("NEW");
  });
});

describe("applyNamePatch", () => {
  it("writes the whole name and leaves nothing scheduled", () => {
    const patch = applyNamePatch(GODSON, new Date("2026-09-01T15:00:00.000Z"));
    expect(patch).toMatchObject({
      firstName: "Godson",
      middleName: null,
      lastName: "Chukwuemeka",
      pendingFirstName: null,
      pendingMiddleName: null,
      pendingLastName: null,
      pendingNameEffectiveAt: null,
    });
  });
});
