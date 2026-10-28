import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { toKobo, koboToNumber, addKobo, subKobo } = await import("../money.js");
const { PLATFORM_FEE_TYPES, INTERNAL_MOVEMENT_TYPES } = await import("../limits.js");

const SRC = path.resolve(__dirname, "..");
const read = (rel: string) =>
  fs
    .readFileSync(path.join(SRC, rel), "utf8")
    .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "")
    .replace(/^[ \t]*\/\/.*$/gm, "");

const routes = (read("routes/routes.ts") + "\n" + read("transfers/externalCore.ts"));
const withdrawal = read("cards/withdrawal.ts");
const webhook = read("webhooks/handleInboundWebhook.ts");
const issuance = read("cards/issuance.ts");

describe("a card withdrawal cannot be denominated by accident", () => {
  it("carries the currency the caller named", () => {
    const decl = routes.slice(
      routes.indexOf('app.post("/api/cards/:cardId/withdraw"'),
      routes.indexOf('app.post("/api/cards/:cardId/withdraw"') + 2600,
    );
    expect(decl).toContain("req.body.amountUsd !== undefined");
    expect(decl).toContain("req.body.amountNgn !== undefined");
    expect(decl).toContain("declaredCurrency");
  });

  it("refuses a mismatch instead of guessing", () => {
    expect(withdrawal).toContain("declaredCurrency && declaredCurrency !== currency");
    expect(withdrawal).toContain('code: "CURRENCY_MISMATCH"');
  });

  it("answers the caller with the card's actual currency", () => {
    expect(routes).toContain('case "CURRENCY_MISMATCH":');
    expect(routes).toContain("cardCurrency: result.failure.cardCurrency");
  });

  it("still accepts a bare amount, read as the card's currency", () => {
    expect(routes).toContain("req.body.amountUsd ?? req.body.amountNgn ?? req.body.amount");
    expect(withdrawal).toContain("declaredCurrency?:");
  });

  it("rejects a non-finite amount before it reaches the debit", () => {
    const at = routes.indexOf('app.post("/api/cards/:cardId/withdraw"');
    expect(routes.slice(at, at + 2600)).toContain("!Number.isFinite(amount)");
  });
});

describe("totals are summed in integer kobo", () => {
  it("the utility totals no longer add floats", () => {
    expect(routes).not.toContain("parseFloat((amount + elecConvFee).toFixed(2))");
    expect(routes).not.toContain("parseFloat((amount + cableConvFee).toFixed(2))");
    expect(routes).toContain("koboToNumber(addKobo(toKobo(amount), toKobo(elecConvFee)))");
    expect(routes).toContain("koboToNumber(addKobo(toKobo(amount), toKobo(cableConvFee)))");
  });

  it("the external transfer total no longer adds floats", () => {
    expect(routes).not.toContain("total = parsed + TRANSFER_FEE;");
    expect(routes).toContain("koboToNumber(addKobo(toKobo(parsed), toKobo(TRANSFER_FEE)))");
  });

  it("the inbound webhook fee is netted in kobo", () => {
    expect(webhook).not.toContain("parseFloat((amount - inboundFee).toFixed(2))");
    expect(webhook).toContain("koboToNumber(subKobo(toKobo(amount), toKobo(inboundFee)))");
  });

  it("gets an answer floats get wrong", () => {
    expect(0.1 + 0.2).not.toBe(0.3);
    expect(koboToNumber(addKobo(toKobo(0.1), toKobo(0.2)))).toBe(0.3);

    expect(parseFloat((1000.1 - 0.3).toFixed(2))).toBe(999.8);
    expect(koboToNumber(subKobo(toKobo("1000.10"), toKobo("0.30")))).toBe(999.8);
  });

  it("keeps every kobo across a long chain, where floats compound", () => {
    let float = 0;
    let exact = 0;
    for (let i = 0; i < 1000; i++) {
      float += 0.07;
      exact = addKobo(exact, toKobo(0.07));
    }
    expect(koboToNumber(exact)).toBe(70);
    expect(float).not.toBe(70);
  });
});

describe("a pending vend is not reported as successful", () => {
  it("guards the email on providerStatus for all four bill routes", () => {
    const guards = routes.match(/if \(u\?\.email && providerStatus === "delivered"\) \{/g) ?? [];
    expect(guards).toHaveLength(4);
  });

  it("has no unguarded bill email left", () => {
    for (const marker of ["📶 Data Purchase", "⚡ Airtime", "📺 Cable TV", "⚡ Electricity"]) {
      const at = routes.indexOf(marker);
      if (at === -1) continue;
      const before = routes.slice(Math.max(0, at - 400), at);
      expect(before, marker).toContain('providerStatus === "delivered"');
    }
  });
});

describe("the daily allowance measures money that actually leaves", () => {
  it("excludes a deposit into the customer's own vault", () => {
    expect(INTERNAL_MOVEMENT_TYPES).toContain("vault_deposit");
  });

  it("still counts card funding, which leaves our view", () => {
    expect(INTERNAL_MOVEMENT_TYPES).not.toContain("card_funding");
    expect(PLATFORM_FEE_TYPES).not.toContain("card_funding");
  });

  it("keeps the platform fees excluded too, for a different reason", () => {
    expect(PLATFORM_FEE_TYPES).toContain("vault_break_penalty");
    expect(PLATFORM_FEE_TYPES).toContain("card_maintenance_fee");
  });

  it("applies both exclusion lists in the scope predicate", () => {
    const limits = read("limits.ts");
    expect(limits).toContain("notInArray(transactions.type, [...PLATFORM_FEE_TYPES, ...INTERNAL_MOVEMENT_TYPES])");
  });
});

describe("every wallet debit route is behind the same guards", () => {
  const debitRoutes = [
    'idempotent("bill.airtime"',
    'idempotent("bill.data"',
    'idempotent("bill.electricity"',
    'idempotent("bill.cable"',
    'app.post("/api/vault/:id/deposit"',
    "app.post(api.subscriptions.create.path",
  ];

  it("rate-limits all of them", () => {
    for (const marker of debitRoutes) {
      const decl = routes.split("\n").find((l) => l.includes(marker));
      expect(decl, marker).toBeTruthy();
      expect(decl, `${marker} has no financialLimiter`).toContain("financialLimiter");
    }
  });

  it("subscribes the subscription route to the limit and fraud checks it had none of", () => {
    const decl = routes.split("\n").find((l) => l.includes("app.post(api.subscriptions.create.path"))!;
    expect(decl).toContain("requireNoLockout");
    expect(decl).toContain("enforceKycLimits");
    expect(decl).toContain("enforceComplianceLimits");
    expect(decl).toContain('enforceFraudControls("wallet.subscription")');
  });
});

describe("every customer-initiated wallet debit is at-most-once", () => {
  const debitRoutes: Array<{ marker: string; scope: string }> = [
    { marker: "app.post(api.transactions.airtime.path", scope: "bill.airtime" },
    { marker: "app.post(api.transactions.data.path", scope: "bill.data" },
    { marker: "app.post(api.transactions.electricity.path", scope: "bill.electricity" },
    { marker: "app.post(api.transactions.cable.path", scope: "bill.cable" },
    { marker: 'app.post("/api/cards/:cardId/fund"', scope: "card.fund" },
    { marker: 'app.post("/api/cards/:cardId/withdraw"', scope: "card.withdraw" },
    { marker: 'app.post("/api/cards/create"', scope: "card.create" },
    { marker: 'app.post("/api/vault/:id/deposit"', scope: "vault.deposit" },
    { marker: 'app.post("/api/vault/:id/withdraw"', scope: "vault.withdraw" },
    { marker: "app.post(api.subscriptions.create.path", scope: "wallet.subscription" },
  ];

  it.each(debitRoutes)("$marker carries idempotent($scope)", ({ marker, scope }) => {
    const decl = routes.split("\n").find((l) => l.includes(marker));
    expect(decl, `${marker} could not be found`).toBeTruthy();
    expect(decl, `${marker} has no idempotency key`).toContain(`idempotent("${scope}"`);
  });

  it("every idempotency scope is distinct, so two routes cannot share a key space", () => {
    const scopes = debitRoutes.map((r) => r.scope);
    expect(new Set(scopes).size).toBe(scopes.length);
  });

  it("the two transfer routes claim their key inside the handler, not as middleware", () => {
    for (const scope of ["transfer.internal", "transfer.external"]) {
      expect(routes).toContain(`scope: "${scope}"`);
    }
    expect(routes).toContain("withIdempotency({");
  });

  it("the card issuance fee and its ledger row are written in one transaction", () => {
    const prepare = issuance.slice(
      issuance.indexOf("export async function prepareCardIssuance"),
      issuance.indexOf("function issuanceProjection"),
    );
    expect(prepare).toContain("db.transaction(async (tx)");
    expect(prepare).toContain("UPDATE wallets SET balance=balance-");
    expect(prepare).toContain("INSERT INTO transactions");
    expect(prepare).toContain("'card_issuance_fee'");
    expect(prepare).toContain("INSERT INTO card_issuance_attempts");
    expect(prepare).toContain("INSERT INTO virtual_cards");
  });
});
