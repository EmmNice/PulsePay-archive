import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

import * as webTx from "@/lib/transactions";
import * as webErrors from "@/lib/errors";

import * as mobTx from "../../../pulsepay-mobile/lib/transactionsLogic";
import * as mobErrors from "../../../pulsepay-mobile/lib/errors";

const REPO = path.resolve(process.cwd(), "../..");

const MY_WALLET = 42;

const TX_ROWS: Array<{ label: string; row: Record<string, unknown> }> = [
  { label: "airtime", row: { type: "airtime", direction: "DEBIT", amount: "500" } },
  { label: "data", row: { type: "data", direction: "DEBIT", amount: "1200" } },
  { label: "electricity", row: { type: "electricity", direction: "DEBIT", amount: "5000" } },
  { label: "cable", row: { type: "cable", direction: "DEBIT", amount: "20750" } },
  { label: "transfer out", row: { type: "transfer", direction: "DEBIT", amount: "1000" } },
  { label: "wallet funding", row: { type: "wallet_funding", direction: "CREDIT", amount: "10000" } },
  { label: "card funding (internal)", row: { type: "card_funding", amount: "5000" } },
  { label: "card withdrawal (internal)", row: { type: "card_withdrawal", amount: "5000" } },
  { label: "vault deposit (internal)", row: { type: "vault_deposit", amount: "2000" } },
  { label: "bill refund", row: { type: "bill_refund", direction: "CREDIT", amount: "20000" } },
  { label: "convenience fee", row: { type: "utility_convenience_fee", amount: "200" } },
  { label: "maintenance fee", row: { type: "card_maintenance_fee", amount: "100" } },
  { label: "subscription", row: { type: "subscription", direction: "DEBIT", amount: "3500" } },

  { label: "unknown + CREDIT", row: { type: "mystery_credit", direction: "CREDIT", amount: "1" } },
  { label: "unknown + DEBIT", row: { type: "mystery_debit", direction: "DEBIT", amount: "1" } },
  { label: "unknown + lowercase credit", row: { type: "x", direction: "credit", amount: "1" } },

  { label: "no direction, credited to me", row: { type: "zzz", toWalletId: MY_WALLET, fromWalletId: 7 } },
  { label: "no direction, debited from me", row: { type: "zzz", fromWalletId: MY_WALLET, toWalletId: 7 } },
  { label: "no direction, both sides mine", row: { type: "zzz", fromWalletId: MY_WALLET, toWalletId: MY_WALLET } },

  { label: "null type", row: { type: null, amount: null } },
  { label: "empty type", row: { type: "", amount: "0" } },
  { label: "whitespace + mixed case type", row: { type: "  AirTime  ", direction: "DEBIT" } },
];

describe("classifyTransaction agrees on both platforms", () => {
  it.each(TX_ROWS)("$label", ({ row }) => {
    const w = webTx.classifyTransaction(row as any, MY_WALLET);
    const m = mobTx.classifyTransaction(row as any, MY_WALLET);

    expect({
      label: w.label,
      category: w.category,
      direction: w.direction,
      internal: w.internal ?? false,
    }).toEqual({
      label: m.label,
      category: m.category,
      direction: m.direction,
      internal: m.internal ?? false,
    });
  });

  it("both still classify with no wallet id at all", () => {
    for (const { row } of TX_ROWS) {
      const w = webTx.classifyTransaction(row as any, null);
      const m = mobTx.classifyTransaction(row as any, null);
      expect(w.direction).toBe(m.direction);
      expect(w.category).toBe(m.category);
      expect(w.label).toBe(m.label);
    }
  });

  it("the internal set is identical, because it decides what is excluded from totals", () => {
    const internalOn = (classify: (r: any, w: number) => { internal?: boolean }) =>
      TX_ROWS.filter(({ row }) => classify(row, MY_WALLET).internal).map((r) => r.label).sort();

    expect(internalOn(webTx.classifyTransaction)).toEqual(internalOn(mobTx.classifyTransaction));
    expect(internalOn(webTx.classifyTransaction).length).toBeGreaterThan(0);
  });
});

describe("isSettled", () => {
  const STATUSES = [
    "completed", "complete", "success", "successful", "delivered", "settled",
    "pending", "processing", "failed", "refunded", "reversed",
    "COMPLETED", " completed ", "", null, undefined,
  ];

  it("the two clients agree with each other", () => {
    for (const status of STATUSES) {
      expect(webTx.isSettled({ status } as any), String(status)).toBe(
        mobTx.isSettled({ status } as any),
      );
    }
  });

  it("neither client counts anything the SERVER would not", () => {
    const src = fs.readFileSync(
      path.join(REPO, "artifacts/api-server/src/fin/categorise.ts"),
      "utf8",
    );
    const block = src.slice(
      src.indexOf("SETTLED_TRANSACTION_STATUSES"),
      src.indexOf("SETTLED_TRANSACTION_STATUS_LIST"),
    );
    const serverSet = new Set([...block.matchAll(/"([a-z]+)"/g)].map((m) => m[1]));
    expect(serverSet.size).toBeGreaterThan(0);

    for (const status of STATUSES) {
      if (typeof status !== "string") continue;
      const normalised = status.trim().toLowerCase();
      if (webTx.isSettled({ status } as any)) {
        expect(serverSet.has(normalised), `client settles "${status}", server does not`).toBe(true);
      }
    }
  });

  it("records the gap: the clients are a strict SUBSET, not an equal set", () => {
    expect(webTx.isSettled({ status: "complete" } as any)).toBe(false);
    expect(webTx.isSettled({ status: "settled" } as any)).toBe(false);
    expect(mobTx.isSettled({ status: "complete" } as any)).toBe(false);
    expect(mobTx.isSettled({ status: "settled" } as any)).toBe(false);
  });
});

describe("toUserMessage agrees on both platforms", () => {
  const CONTEXTS = ["generic", "transfer", "airtime", "login"] as const;

  const ERRORS: Array<{ label: string; error: unknown }> = [
    { label: "plain Error", error: new Error("Something went wrong") },
    { label: "empty message", error: new Error("") },
    { label: "string", error: "Insufficient balance" },
    { label: "null", error: null },
    { label: "undefined", error: undefined },
    { label: "number", error: 500 },
    { label: "object with message", error: { message: "Network request failed" } },
    { label: "very long message", error: new Error("x".repeat(200)) },
    { label: "stack-like", error: new Error("TypeError: Cannot read properties of undefined") },
    { label: "sql-like", error: new Error('relation "transactions" does not exist') },
    { label: "json blob", error: new Error('{"code":"ERR","detail":"nope"}') },
  ];

  it.each(ERRORS)("$label, in every context", ({ error }) => {
    for (const context of CONTEXTS) {
      expect(
        webErrors.toUserMessage(error, context as any),
        `context=${context}`,
      ).toBe(mobErrors.toUserMessage(error, context as any));
    }
  });

  it("every dynamic code passes the server's own sentence through, on both platforms", () => {
    const union = [
      ...new Set<string>([
        ...(webErrors.DYNAMIC_MESSAGE_CODES as readonly string[]),
        ...(mobErrors.DYNAMIC_MESSAGE_CODES as readonly string[]),
      ]),
    ];
    expect(union.length).toBeGreaterThanOrEqual(12);

    for (const code of union) {
      const serverSentence = `Server detail for ${code} that only the server can compose.`;
      const err = Object.assign(new Error(serverSentence), { code });

      expect(webErrors.toUserMessage(err, "transfer"), `web shadowed ${code}`).toBe(serverSentence);
      expect(mobErrors.toUserMessage(err, "transfer"), `mobile shadowed ${code}`).toBe(
        serverSentence,
      );
    }
  });

  it("the documentation lists agree too, since an incomplete one defeats its own purpose", () => {
    expect([...webErrors.DYNAMIC_MESSAGE_CODES].sort()).toEqual(
      [...mobErrors.DYNAMIC_MESSAGE_CODES].sort(),
    );
  });
});

/*
 * Money and security rules are no longer copied between the apps, so "both copies agree" is replaced
 * by the stronger property: there is only one copy. Each rule lives in a shared package and neither app
 * may grow its own again.
 */
describe("business rules have one implementation", () => {
  const SHARED: Array<{ rule: string; pkg: string; mustNotExist: string[] }> = [
    {
      rule: "amount input, affordability, discounts, utility fees, referrals",
      pkg: "@workspace/money-rules",
      mustNotExist: [
        "artifacts/pulsepay-web/src/lib/amountInput.ts",
        "artifacts/pulsepay-web/src/lib/affordability.ts",
        "artifacts/pulsepay-web/src/lib/discountLogic.ts",
        "artifacts/pulsepay-web/src/lib/referralsLogic.ts",
        "artifacts/pulsepay-mobile/lib/amountInput.ts",
        "artifacts/pulsepay-mobile/lib/affordability.ts",
        "artifacts/pulsepay-mobile/lib/referralsLogic.ts",
      ],
    },
  ];

  it.each(SHARED)("$rule live in $pkg and nowhere else", ({ mustNotExist }) => {
    for (const file of mustNotExist) {
      expect(fs.existsSync(path.join(REPO, file)), `${file} is a second copy of a shared rule`).toBe(false);
    }
  });

  it("neither app re-implements a shared money rule under its own name", () => {
    const RULES = [
      "function checkAffordability",
      "function quoteDiscount",
      "function sanitiseAmountInput",
      "function parseAmountInput",
      "function utilityTotal",
      "function utilityCharge",
      "function canQuoteTotal",
      "function referralShareLink",
      "function referralDisplay",
      "function historyTotals",
      "TRANSACTION_TYPES",
      "function pendingRequest",
      "function shouldLockAfterBackground(input",
    ];
    const roots = ["artifacts/pulsepay-web/src", "artifacts/pulsepay-mobile"].map((r) => path.join(REPO, r));
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name === "__tests__" || entry.name.startsWith(".")) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(entry.name)) {
          const src = fs.readFileSync(full, "utf8");
          for (const rule of RULES) if (src.includes(rule)) offenders.push(`${path.relative(REPO, full)}: ${rule}`);
        }
      }
    };
    roots.forEach(walk);
    expect(offenders, "move the rule into the shared package instead").toEqual([]);
  });
});
