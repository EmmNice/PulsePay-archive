/**
 * Three paths credit a card funding. All three must agree, and none may
 * credit twice.
 *
 * `POST /api/wallet/fund-card/verify`, `GET /api/flutterwave/callback` and the
 * Flutterwave webhook can each credit the same payment. They had drifted:
 *
 * 1. NO KYC BALANCE CAP on either of the first two. Both wrote
 *    `balance + amount` with a bare `WHERE id = <wallet>`. Every other credit
 *    path enforces the tier cap — `storage.creditWallet` folds it into the same
 *    locked UPDATE, the webhook resolves it with `balanceCapFor` and hard-fails
 *    on CAP_EXCEEDED, the internal transfer applies the recipient's. So a Tier 0
 *    wallet capped at ₦20,000 could be filled to ₦1,000,000 per funding, and the
 *    money was then spendable through routes that check the size of each payment
 *    but never where the balance came from.
 *
 * 2. NON-ATOMIC IDEMPOTENCY. All three did
 *    `SELECT id FROM transactions WHERE note = <marker>` and then INSERT. Under
 *    READ COMMITTED that is not exclusion: two paths both read "not credited" and
 *    both credit. The wallet row lock serialised the writes; both had already
 *    decided. The comment called it "atomic idempotency check + credit". The
 *    marker string was unified earlier, which fixed the *mismatch* between paths,
 *    not the *atomicity*.
 *
 * 3. NO INBOUND FEE on the redirect callback, so funding through the browser was
 *    free while funding through the webhook was not.
 *
 * 4. The redirect leaked the funding amount. `?success=card&amount=<n>` on an
 *    unauthenticated URL: a caller who learned somebody else's reference could not
 *    take the money (the beneficiary comes from the provider's verified metadata)
 *    but was told how much that person had just funded.
 *
 * The fix is a unique index on the credit marker plus routing all three through
 * `storage.creditWallet`. These tests exercise the real index against a real
 * Postgres and pin the call sites.
 */
import fs from "fs";
import path from "path";

import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { PGlite } from "@electric-sql/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { creditNoteTag, isDuplicateCreditMarker } = await import("../idempotency.js");
const { createCreditMarkerIndexSql, duplicateMarkerCountSql, CREDIT_MARKER_INDEX } = await import(
  "../migrate_wallet_integrity.js"
);

const SRC = path.resolve(__dirname, "..");
const read = (rel: string) =>
  fs
    .readFileSync(path.join(SRC, rel), "utf8")
    .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "")
    .replace(/^[ \t]*\/\/.*$/gm, "");

const client = new PGlite();

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE transactions (
      id serial PRIMARY KEY,
      to_wallet_id integer,
      amount numeric(12,2) NOT NULL,
      type text NOT NULL,
      status text NOT NULL DEFAULT 'completed',
      note text,
      bill_provider text,
      reconciliation_status         text,
      last_requery_at               timestamp,
      requery_attempts              integer NOT NULL DEFAULT 0,
      provider_status               text,
      reconciliation_note           text,
      meter_token                   text,
      meter_token_at                timestamp
    );
  `);
});

beforeEach(async () => {
  await client.exec(`DELETE FROM transactions;`);
});

const insert = (note: string, amount = "1000.00") =>
  client.query(`INSERT INTO transactions (to_wallet_id, amount, type, note) VALUES (1, $2, 'card_funding', $1)`, [
    note,
    amount,
  ]);

describe("the credit marker", () => {
  it("is path-independent for card funding, so all three paths collide", () => {
    const fromVerify = creditNoteTag({ kind: "card_credit", provider: "flutterwave", reference: "PP-CARD-1" });
    const fromCallback = creditNoteTag({ kind: "card_credit", provider: "flutterwave", reference: "PP-CARD-1" });
    const fromWebhook = creditNoteTag({ kind: "card_credit", provider: "flutterwave", reference: "PP-CARD-1" });
    expect(fromVerify).toBe(fromCallback);
    expect(fromCallback).toBe(fromWebhook);
    expect(fromVerify).toBe("card_ref:PP-CARD-1");
  });

  it("stays provider-namespaced for bank credits, which may share a reference", () => {
    expect(creditNoteTag({ kind: "bank_credit", provider: "psb", reference: "R1" })).toBe("psb_ref:R1");
    expect(creditNoteTag({ kind: "bank_credit", provider: "flutterwave", reference: "R1" })).toBe("flutterwave_ref:R1");
  });
});

describe("the unique index makes a second credit impossible", () => {
  beforeEach(async () => {
    await client.exec(createCreditMarkerIndexSql());
  });

  it("refuses a second transaction carrying the same marker", async () => {
    const marker = creditNoteTag({ kind: "card_credit", provider: "flutterwave", reference: "PP-CARD-2" });
    await insert(marker);
    await expect(insert(marker)).rejects.toThrow();
  });

  it("raises the SQLSTATE the application recognises as already-credited", async () => {
    const marker = creditNoteTag({ kind: "card_credit", provider: "flutterwave", reference: "PP-CARD-3" });
    await insert(marker);
    let caught: unknown;
    try {
      await insert(marker);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeTruthy();
    expect(isDuplicateCreditMarker(caught)).toBe(true);
  });

  it("recognises the violation through a wrapped error, as ORMs throw them", () => {
    const inner: any = new Error("duplicate key value violates unique constraint");
    inner.code = "23505";
    const wrapped = new Error("Failed query", { cause: new Error("nested", { cause: inner }) });
    expect(isDuplicateCreditMarker(wrapped)).toBe(true);
  });

  it("does not mistake an unrelated failure for already-credited", () => {
    const other: any = new Error("connection terminated");
    other.code = "08006";
    expect(isDuplicateCreditMarker(other)).toBe(false);
    expect(isDuplicateCreditMarker(new Error("Wallet not found"))).toBe(false);
    expect(isDuplicateCreditMarker(undefined)).toBe(false);
  });

  it("leaves ordinary narrations alone, which legitimately repeat", async () => {
    // `note` is free text on normal transactions. Only the machine-generated
    // `<kind>_ref:<reference>` markers are constrained.
    await insert("Paid Netflix subscription");
    await insert("Paid Netflix subscription");
    await insert("Transfer to John");
    await insert("Transfer to John");
    const { rows } = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM transactions`);
    expect(rows[0].n).toBe(4);
  });

  it("still allows different references", async () => {
    await insert(creditNoteTag({ kind: "card_credit", provider: "flutterwave", reference: "A" }));
    await insert(creditNoteTag({ kind: "card_credit", provider: "flutterwave", reference: "B" }));
    const { rows } = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM transactions`);
    expect(rows[0].n).toBe(2);
  });

  it("is idempotent to create, so a redeploy is a no-op", async () => {
    await client.exec(createCreditMarkerIndexSql());
    await client.exec(createCreditMarkerIndexSql());
    const { rows } = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_indexes WHERE indexname = $1`,
      [CREDIT_MARKER_INDEX.name],
    );
    expect(rows[0].n).toBe(1);
  });
});

describe("pre-existing double credits are reported, not hidden", () => {
  it("counts markers that already appear twice", async () => {
    // The migration checks this BEFORE creating the index, because an index cannot
    // be created NOT VALID — it would fail the deploy on historical damage.
    const marker = creditNoteTag({ kind: "card_credit", provider: "flutterwave", reference: "DUPE" });
    await client.exec(`DROP INDEX IF EXISTS ${CREDIT_MARKER_INDEX.name};`);
    await insert(marker);
    await insert(marker);
    const { rows } = await client.query<{ n: number }>(duplicateMarkerCountSql());
    expect(rows[0].n).toBe(1);
    await expect(client.exec(createCreditMarkerIndexSql())).rejects.toThrow();
  });
});

describe("all three credit paths go through storage.creditWallet with a cap", () => {
  const routes = read("routes/routes.ts");
  const handler = (marker: string) => {
    const at = routes.indexOf(marker);
    expect(at, marker).toBeGreaterThan(-1);
    return routes.slice(at, routes.indexOf("\n  });", at));
  };

  const verify = handler('app.post("/api/wallet/fund-card/verify"');
  const callback = handler('app.get("/api/flutterwave/callback"');

  /*
   * The cap is resolved by `balanceCapForWallet(db, wallet.id)`, not `balanceCapFor(kycTier)`.
   * That is the grant-aware helper: it selects the customer's premium_vip_* columns and returns
   * `undefined` (no ceiling) for an approved Ultimate customer, where the tier-only form capped
   * them at the Tier 3 figure they no longer have. Same protection, now honouring the grant.
   */
  it("fund-card/verify enforces the balance cap (grant-aware)", () => {
    expect(verify).toContain("capLimit");
    expect(verify).toContain("balanceCapForWallet(db, wallet.id)");
    expect(verify).toContain('err?.message === "CAP_EXCEEDED"');
  });

  it("the redirect callback enforces it too", () => {
    expect(callback).toContain("balanceCapForWallet(db, wallet.id)");
    expect(callback).toContain('err?.message === "CAP_EXCEEDED"');
  });

  it("neither writes a raw balance UPDATE any more", () => {
    for (const [name, body] of [["verify", verify], ["callback", callback]] as const) {
      expect(body, name).not.toContain("${wallets.balance} + ");
      expect(body, name).toContain("storage.creditWallet(");
    }
  });

  it("neither uses the non-atomic marker read any more", () => {
    for (const [name, body] of [["verify", verify], ["callback", callback]] as const) {
      expect(body, name).not.toContain("eq(transactions.note, noteTag)");
      expect(body, name).toContain("isDuplicateCreditMarker(err)");
    }
  });

  it("the redirect callback deducts the inbound fee, like the webhook", () => {
    expect(callback).toContain("computeInboundFee(amountNgn)");
    // In integer kobo, not floats.
    expect(callback).toContain("subKobo(toKobo(amountNgn), toKobo(inboundFee))");
  });

  it("the redirect no longer publishes the funding amount in the URL", () => {
    expect(callback).not.toContain('"/add-funds?success=card&amount="');
    expect(callback).toContain('res.redirect("/add-funds?success=card")');
  });
});

describe("creditWallet derives its running balance in kobo", () => {
  const storage = read("storage.ts");
  const at = storage.indexOf("async creditWallet");
  const body = storage.slice(at, storage.indexOf("\n  }", at));

  it("no longer subtracts in floating point", () => {
    // debitWallet was fixed for this and says so in a comment; its mirror image
    // was not, so a credit could write a "before" that did not reconcile against
    // the previous row's "after" by a kobo.
    expect(body).not.toContain("balanceAfter - amount");
    expect(body).toContain("subKobo(balanceAfterKobo, toKobo(amount.toFixed(2)))");
  });
});
