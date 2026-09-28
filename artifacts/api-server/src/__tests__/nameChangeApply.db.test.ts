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

const {
  applyNameChangeNow,
  mirrorWalletName,
  mirrorQrSettlementName,
  mirrorBeneficiaryName,
  allAccountsWithName,
  applyNamePatch,
} = await import("../nameChangeApply");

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
    CREATE TABLE virtual_cards (
      id serial PRIMARY KEY,
      user_id text,
      card_id text,
      name_on_card text,
      status text DEFAULT 'active'
    );
    CREATE TABLE saved_beneficiaries (
      id serial PRIMARY KEY,
      user_id text,
      account_number text,
      account_name text,
      bank_code text DEFAULT 'internal',
      bank_name text DEFAULT 'PulsePay',
      transfer_type text DEFAULT 'external',
      last_used_at timestamp,
      use_count integer DEFAULT 1
    );
    CREATE TABLE qr_merchants (
      id serial PRIMARY KEY,
      user_id text,
      merchant_no text,
      name text,
      tin text,
      account_no text,
      account_name text,
      merchant_bears_fee boolean DEFAULT true,
      status text DEFAULT 'ACTIVE',
      created_at timestamp DEFAULT now(),
      updated_at timestamp DEFAULT now()
    );
  `);
});

beforeEach(async () => {
  await client.exec(
    `DELETE FROM users; DELETE FROM virtual_accounts; DELETE FROM virtual_cards; DELETE FROM qr_merchants; DELETE FROM saved_beneficiaries;`,
  );
  await client.exec(`
    INSERT INTO users (id, first_name, last_name, kyc_tier, allow_name_edit)
    VALUES ('u1', 'Fan', 'Base', 3, true);
    INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number, bank_name, bank_code, provider, all_accounts)
    VALUES ('u1', 'ref-u1', 'PP / Base Fan', '1100090640', '9PSB', '120001', 'psb',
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
    const out = await mirrorWalletName({ accountNumber: "1100090640", heldName: "   ", db: testDb as any });
    expect(out).toEqual({ columnUpdated: false, blobUpdated: false });
    expect((await walletRow()).account_name).toBe("PP / Base Fan");
  });
});

describe("only the confirmed wallet is touched", () => {
  it("leaves a legacy row belonging to the same customer alone", async () => {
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
    expect(row.allow_name_edit).toBe(false);
    expect((await walletRow()).account_name).toBe("PULSEPAY/CHUKWUEMEKA GODSON");
  });

  it("clears any pending self-serve change so it cannot land later and overwrite this", async () => {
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
    const stale: string[] = [];
    await applyNameChangeNow(
      { userId: "u1", name: GODSON, kycTier: 3, providerHeldName: null, accountNumber: "1100090640" },
      { db: testDb as any, onStaleSurface: ({ surface }) => stale.push(surface) },
    );
    expect((await userRow()).first_name).toBe("Godson");
    expect((await walletRow()).account_name).toBe("PP / Base Fan");
    expect(stale).toContain("virtual_accounts.account_name");
  });

  it("reports the card face only for a customer who actually holds a card", async () => {
    // The card surface is read from the table, not assumed. Listing a reissue for somebody with no
    // card would put fictional work in front of an admin.
    const without: string[] = [];
    await applyNameChangeNow(
      { userId: "u1", name: GODSON, kycTier: 3, providerHeldName: "PULSEPAY/CHUKWUEMEKA GODSON", accountNumber: "1100090640" },
      { db: testDb as any, onStaleSurface: ({ surface }) => without.push(surface) },
    );
    expect(without).not.toContain("virtual_cards.name_on_card");

    await client.exec(`
      INSERT INTO virtual_cards (user_id, card_id, name_on_card)
      VALUES ('u1', 'card-1', 'BASE FAN')
    `);
    const withCard: string[] = [];
    const result = await applyNameChangeNow(
      { userId: "u1", name: GODSON, kycTier: 3, providerHeldName: "PULSEPAY/CHUKWUEMEKA GODSON", accountNumber: "1100090640" },
      { db: testDb as any, onStaleSurface: ({ surface }) => withCard.push(surface) },
    );
    expect(withCard).toContain("virtual_cards.name_on_card");
    expect(result.surfaces.some((s) => s.id === "virtual_cards.name_on_card")).toBe(true);
  });

  it("leaves the embossed name on the card untouched", async () => {
    // There is no rename at the issuer, so writing our own value here would make the app disagree
    // with the plastic in the customer's hand.
    await client.exec(`
      INSERT INTO virtual_cards (user_id, card_id, name_on_card)
      VALUES ('u1', 'card-1', 'BASE FAN')
    `);
    await applyNameChangeNow(
      { userId: "u1", name: GODSON, kycTier: 3, providerHeldName: "PULSEPAY/CHUKWUEMEKA GODSON", accountNumber: "1100090640" },
      { db: testDb as any },
    );
    const r: any = await client.query(`SELECT name_on_card FROM virtual_cards WHERE card_id = 'card-1'`);
    expect(r.rows[0].name_on_card).toBe("BASE FAN");
  });
});

describe("the customers who pay this one stop seeing the old name", () => {
  // The surface the complaint was really about. Another customer's saved list is a cached name
  // enquiry, and once 9PSB hold the new name the stored copy is a name the bank no longer returns.
  const saveBeneficiary = (
    owner: string,
    accountNumber = "1100090640",
    accountName = "Fan",
    opts: { bankCode?: string; transferType?: string } = {},
  ) =>
    client.query(
      `INSERT INTO saved_beneficiaries (user_id, account_number, account_name, bank_code, bank_name, transfer_type)
       VALUES ($1, $2, $3, $4, 'PulsePay', $5)`,
      [
        owner,
        accountNumber,
        accountName,
        opts.bankCode ?? "pulsepay",
        opts.transferType ?? "internal",
      ],
    );

  const savedName = async (owner: string) => {
    const r: any = await client.query(
      `SELECT account_name FROM saved_beneficiaries WHERE user_id = $1`,
      [owner],
    );
    return r.rows[0]?.account_name;
  };

  it("rewrites every other customer's copy, not just the one who transfers next", async () => {
    await saveBeneficiary("u2");
    await saveBeneficiary("u3");
    const count = await mirrorBeneficiaryName({
      accountNumber: "1100090640",
      heldName: "PULSEPAY/CHUKWUEMEKA GODSON",
      bankCode: "120001",
      db: testDb as any,
    });
    expect(count).toBe(2);
    expect(await savedName("u2")).toBe("PULSEPAY/CHUKWUEMEKA GODSON");
    expect(await savedName("u3")).toBe("PULSEPAY/CHUKWUEMEKA GODSON");
  });

  it("fixes a surname-only change, which the old self-healing path could never do", async () => {
    // The internal-transfer write stores `firstName` alone, so re-saving produced the same value and
    // a changed surname never propagated at all.
    await saveBeneficiary("u2", "1100090640", "Fan");
    await mirrorBeneficiaryName({
      accountNumber: "1100090640",
      heldName: "PULSEPAY/CHUKWUEMEKA GODSON",
      bankCode: "120001",
      db: testDb as any,
    });
    expect(await savedName("u2")).toContain("CHUKWUEMEKA");
  });

  it("leaves a different person who happens to share the account number at another bank", async () => {
    // A ten-digit NUBAN is not unique across banks. Renaming a stranger's beneficiary would be far
    // worse than leaving one stale.
    await saveBeneficiary("u2", "1100090640", "SOMEBODY ELSE", {
      bankCode: "044",
      transferType: "external",
    });
    const count = await mirrorBeneficiaryName({
      accountNumber: "1100090640",
      heldName: "PULSEPAY/CHUKWUEMEKA GODSON",
      bankCode: "120001",
      db: testDb as any,
    });
    expect(count).toBeNull();
    expect(await savedName("u2")).toBe("SOMEBODY ELSE");
  });

  it("updates an external row saved at the wallet's own bank", async () => {
    await saveBeneficiary("u2", "1100090640", "PULSEPAY/BASE FAN", {
      bankCode: "120001",
      transferType: "external",
    });
    expect(
      await mirrorBeneficiaryName({
        accountNumber: "1100090640",
        heldName: "PULSEPAY/CHUKWUEMEKA GODSON",
        bankCode: "120001",
        db: testDb as any,
      }),
    ).toBe(1);
  });

  it("reports null when nobody has this customer saved", async () => {
    expect(
      await mirrorBeneficiaryName({
        accountNumber: "1100090640",
        heldName: "PULSEPAY/CHUKWUEMEKA GODSON",
        bankCode: "120001",
        db: testDb as any,
      }),
    ).toBeNull();
  });

  it("reports zero — not null — when every copy already carries the new name", async () => {
    // Zero means there was something to check and nothing to change. Null means there was nobody.
    await saveBeneficiary("u2", "1100090640", "PULSEPAY/CHUKWUEMEKA GODSON");
    expect(
      await mirrorBeneficiaryName({
        accountNumber: "1100090640",
        heldName: "PULSEPAY/CHUKWUEMEKA GODSON",
        bankCode: "120001",
        db: testDb as any,
      }),
    ).toBe(0);
  });

  it("is rewritten by an approval, and counted in the result", async () => {
    await saveBeneficiary("u2");
    const result = await applyNameChangeNow(
      { userId: "u1", name: GODSON, kycTier: 3, providerHeldName: "PULSEPAY/CHUKWUEMEKA GODSON", accountNumber: "1100090640" },
      { db: testDb as any },
    );
    expect(result.beneficiariesMirrored).toBe(1);
    expect(await savedName("u2")).toBe("PULSEPAY/CHUKWUEMEKA GODSON");
  });

  it("is left alone when 9PSB have not renamed the wallet", async () => {
    // Our copy must match what a name enquiry returns. Writing the requested name early would make
    // the payer's list disagree with the bank.
    await saveBeneficiary("u2");
    const result = await applyNameChangeNow(
      { userId: "u1", name: GODSON, kycTier: 3, providerHeldName: null, accountNumber: "1100090640" },
      { db: testDb as any },
    );
    expect(result.beneficiariesMirrored).toBeNull();
    expect(await savedName("u2")).toBe("Fan");
  });
});

describe("a customer with no wallet is not told their wallet is stale", () => {
  it("reports no wallet surface at all", async () => {
    // An outstanding item pointing at nothing is how a report stops being read.
    await client.exec(`DELETE FROM virtual_accounts`);
    const stale: string[] = [];
    const result = await applyNameChangeNow(
      { userId: "u1", name: GODSON, kycTier: 3, providerHeldName: null, accountNumber: null },
      { db: testDb as any, onStaleSurface: ({ surface }) => stale.push(surface) },
    );
    expect(stale).not.toContain("virtual_accounts.account_name");
    expect(result.surfaces.some((s) => s.id === "virtual_accounts.account_name")).toBe(false);
    // The name still landed where PulsePay owns it.
    expect((await userRow()).first_name).toBe("Godson");
  });

  it("still reports the wallet when one exists and the bank has not renamed it", async () => {
    const stale: string[] = [];
    await applyNameChangeNow(
      { userId: "u1", name: GODSON, kycTier: 3, providerHeldName: null, accountNumber: "1100090640" },
      { db: testDb as any, onStaleSurface: ({ surface }) => stale.push(surface) },
    );
    expect(stale).toContain("virtual_accounts.account_name");
  });
});

describe("the QR settlement name follows the wallet", () => {
  const addMerchant = (accountNo = "1100090640", accountName = "PULSEPAY/BASE FAN", userId = "u1") =>
    client.query(
      `INSERT INTO qr_merchants (user_id, merchant_no, name, tin, account_no, account_name)
       VALUES ($1, 'M0000033800', 'Base Fan Stores', '12345678', $2, $3)`,
      [userId, accountNo, accountName],
    );

  const merchantRow = async () => {
    const r: any = await client.query(`SELECT name, account_name FROM qr_merchants WHERE user_id = 'u1'`);
    return r.rows[0];
  };

  it("mirrors the wallet's new name onto the settlement record", async () => {
    // This was drifting: a customer who renamed kept the old name on their QR settlement record
    // forever, because nothing updated it.
    await addMerchant();
    const out = await mirrorQrSettlementName({
      userId: "u1",
      accountNumber: "1100090640",
      heldName: "PULSEPAY/CHUKWUEMEKA GODSON",
      db: testDb as any,
    });
    expect(out).toBe(true);
    expect((await merchantRow()).account_name).toBe("PULSEPAY/CHUKWUEMEKA GODSON");
  });

  it("keeps the registration name that 9PSB recorded", async () => {
    // `qr_merchants.name` is the snapshot of what was registered. A mismatch with the current name is
    // a fact worth seeing, not something to overwrite.
    await addMerchant();
    await mirrorQrSettlementName({
      userId: "u1",
      accountNumber: "1100090640",
      heldName: "PULSEPAY/CHUKWUEMEKA GODSON",
      db: testDb as any,
    });
    expect((await merchantRow()).name).toBe("Base Fan Stores");
  });

  it("reports null, not failure, when the customer has no QR merchant", async () => {
    expect(
      await mirrorQrSettlementName({
        userId: "u1",
        accountNumber: "1100090640",
        heldName: "PULSEPAY/CHUKWUEMEKA GODSON",
        db: testDb as any,
      }),
    ).toBeNull();
  });

  it("ignores a merchant settling into a different wallet", async () => {
    // Matched on user AND account, because only the wallet being renamed has a new name.
    await addMerchant("9999999999", "SOMEONE ELSE");
    expect(
      await mirrorQrSettlementName({
        userId: "u1",
        accountNumber: "1100090640",
        heldName: "PULSEPAY/CHUKWUEMEKA GODSON",
        db: testDb as any,
      }),
    ).toBeNull();
    expect((await merchantRow()).account_name).toBe("SOMEONE ELSE");
  });

  it("is mirrored by an approval, and reported as mirrored", async () => {
    await addMerchant();
    const result = await applyNameChangeNow(
      { userId: "u1", name: GODSON, kycTier: 3, providerHeldName: "PULSEPAY/CHUKWUEMEKA GODSON", accountNumber: "1100090640" },
      { db: testDb as any },
    );
    expect(result.qrSettlementMirrored).toBe(true);
    expect((await merchantRow()).account_name).toBe("PULSEPAY/CHUKWUEMEKA GODSON");
  });

  it("is not mirrored, and not reported, when the bank has not renamed the wallet", async () => {
    // Nothing truthful to copy: the settlement name must match what 9PSB holds on the NUBAN.
    await addMerchant();
    const result = await applyNameChangeNow(
      { userId: "u1", name: GODSON, kycTier: 3, providerHeldName: null, accountNumber: "1100090640" },
      { db: testDb as any },
    );
    expect(result.qrSettlementMirrored).toBeNull();
    expect((await merchantRow()).account_name).toBe("PULSEPAY/BASE FAN");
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
