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
    expect(body).not.toContain("balanceAfter - amount");
    expect(body).toContain("subKobo(balanceAfterKobo, toKobo(amount.toFixed(2)))");
  });
});
