import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

import * as webTx from "@/lib/transactions";
import * as webErrors from "@/lib/errors";
import * as webAfford from "@/lib/affordability";
import * as webDiscount from "@/lib/discountLogic";
import * as webAmount from "@/lib/amountInput";
import * as webReferrals from "@/lib/referralsLogic";

import * as mobTx from "../../../pulsepay-mobile/lib/transactionsLogic";
import * as mobErrors from "../../../pulsepay-mobile/lib/errors";
import * as mobAfford from "../../../pulsepay-mobile/lib/affordability";
import * as mobDiscount from "../../../pulsepay-mobile/lib/discountLogic";
import * as mobAmount from "../../../pulsepay-mobile/lib/amountInput";
import * as mobReferrals from "../../../pulsepay-mobile/lib/referralsLogic";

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

describe("checkAffordability agrees on both platforms", () => {
  const CASES: Array<[number | null | undefined, number | null | undefined]> = [
    [1000, 5000],
    [5000, 5000],
    [5001, 5000],
    [20950, 20800],
    [20750, 20800],
    [0, 5000],
    [-5, 5000],
    [1000, 0],
    [0.1 + 0.2, 0.3],
    [1000.005, 1000.01],
    [19000.01, 19000],
    [1000, null],
    [1000, undefined],
    [null, 5000],
    [undefined, 5000],
    [NaN, 5000],
    [1000, NaN],
    [Infinity, 5000],
    [1000, Infinity],
  ];

  it.each(CASES)("payable=%s balance=%s", (payable, balance) => {
    expect(webAfford.checkAffordability(payable, balance)).toEqual(
      mobAfford.checkAffordability(payable, balance),
    );
  });

  it("web additionally accepts the string balance the browser is actually sent", () => {
    expect(webAfford.checkAffordability("20950", "20800")).toEqual(
      mobAfford.checkAffordability(20950, 20800),
    );
    expect(webAfford.checkAffordability("1000.00", "5000.00")).toEqual(
      mobAfford.checkAffordability(1000, 5000),
    );
  });

  it("a non-numeric string is unknown on web, not zero", () => {
    expect(webAfford.checkAffordability(1000, "")).toEqual({
      known: false,
      affordable: true,
      shortfall: 0,
    });
    expect(webAfford.checkAffordability(1000, "abc")).toEqual({
      known: false,
      affordable: true,
      shortfall: 0,
    });
  });
});

describe("quoteDiscount agrees on both platforms", () => {
  const RULES = {
    airtime: { MTN: 2, GLO: 0, AIRTEL: 2.5 },
    data: { "mtn-1.5gb-30": 20, "MTN:mtn-1.5gb-30": 25 },
    cable: { DSTV: 100, "DSTV:dstv-compact": 150 },
    electricity: { IKEDC: 50 },
  } as any;

  const CASES: Array<{ label: string; input: any }> = [
    { label: "airtime percent", input: { kind: "airtime", faceValue: 1000, biller: "MTN", rules: RULES } },
    { label: "airtime fractional percent", input: { kind: "airtime", faceValue: 1000, biller: "AIRTEL", rules: RULES } },
    { label: "airtime zero rule", input: { kind: "airtime", faceValue: 1000, biller: "GLO", rules: RULES } },
    { label: "airtime unknown biller", input: { kind: "airtime", faceValue: 1000, biller: "NINEMOBILE", rules: RULES } },
    { label: "data plan flat", input: { kind: "data", faceValue: 1200, planId: "mtn-1.5gb-30", rules: RULES } },
    { label: "data biller:plan wins", input: { kind: "data", faceValue: 1200, planId: "mtn-1.5gb-30", biller: "MTN", rules: RULES } },
    { label: "cable flat", input: { kind: "cable", faceValue: 20750, biller: "DSTV", rules: RULES } },
    { label: "cable biller:plan", input: { kind: "cable", faceValue: 20750, biller: "DSTV", planId: "dstv-compact", rules: RULES } },
    { label: "electricity flat", input: { kind: "electricity", faceValue: 5000, biller: "IKEDC", rules: RULES } },

    { label: "discount exceeds face", input: { kind: "cable", faceValue: 50, biller: "DSTV", rules: RULES } },
    { label: "discount equals face", input: { kind: "cable", faceValue: 100, biller: "DSTV", rules: RULES } },
    { label: "percent over 100", input: { kind: "airtime", faceValue: 1000, biller: "MTN", rules: { airtime: { MTN: 250 } } } },

    { label: "zero face", input: { kind: "airtime", faceValue: 0, biller: "MTN", rules: RULES } },
    { label: "negative face", input: { kind: "airtime", faceValue: -100, biller: "MTN", rules: RULES } },
    { label: "NaN face", input: { kind: "airtime", faceValue: NaN, biller: "MTN", rules: RULES } },
    { label: "no rules at all", input: { kind: "airtime", faceValue: 1000, biller: "MTN" } },
    { label: "empty rules", input: { kind: "data", faceValue: 1000, planId: "x", rules: {} } },

    { label: "rounding", input: { kind: "airtime", faceValue: 333.33, biller: "AIRTEL", rules: RULES } },
  ];

  it.each(CASES)("$label", ({ input }) => {
    expect(webDiscount.quoteDiscount(input)).toEqual(mobDiscount.quoteDiscount(input));
  });

  it("discountBadge is deliberately NOT held to parity", () => {
    const webSrc = fs.readFileSync(
      path.join(REPO, "artifacts/pulsepay-web/src/lib/discountLogic.ts"),
      "utf8",
    );
    expect(webSrc).toContain("export function discountBadge");

    const callers = fs
      .readdirSync(path.join(REPO, "artifacts/pulsepay-web/src/pages"))
      .filter((f) => f.endsWith(".tsx"))
      .filter((f) =>
        fs
          .readFileSync(path.join(REPO, "artifacts/pulsepay-web/src/pages", f), "utf8")
          .includes("discountBadge("),
      );
    expect(callers).toEqual([]);
  });
});

describe("the amount formatter agrees on both platforms", () => {
  const INPUTS = [
    "",
    "0",
    "1",
    "100000",
    "100,000",
    "1,234,567.89",
    "₦ 5,000",
    "  2500  ",
    "1.2.3",
    "1500.",
    "1500.5",
    "1500.567",
    ".5",
    "abc",
    "20000abc",
    "-500",
    "00012",
    "999999999999",
  ];

  it.each(INPUTS)("sanitiseAmountInput(%j)", (raw) => {
    expect(webAmount.sanitiseAmountInput(raw)).toBe(mobAmount.sanitiseAmountInput(raw));
  });

  it.each(INPUTS)("groupAmountInput(sanitise(%j))", (raw) => {
    const clean = webAmount.sanitiseAmountInput(raw);
    expect(webAmount.groupAmountInput(clean)).toBe(mobAmount.groupAmountInput(clean));
  });

  it.each(INPUTS)("parseAmountInput(sanitise(%j))", (raw) => {
    const clean = webAmount.sanitiseAmountInput(raw);
    expect(webAmount.parseAmountInput(clean)).toBe(mobAmount.parseAmountInput(clean));
  });

  it("both round-trip a grouped value, which is what the field hands back each keystroke", () => {
    for (const raw of ["100000", "1234567.89", "20000"]) {
      const grouped = webAmount.groupAmountInput(raw);
      expect(webAmount.sanitiseAmountInput(grouped)).toBe(raw);
      expect(mobAmount.sanitiseAmountInput(grouped)).toBe(raw);
    }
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

describe("referral copy and figures agree on both platforms", () => {
  it("the fallbacks are the same numbers", () => {
    expect(webReferrals.FALLBACK_REWARD_NGN).toBe(mobReferrals.FALLBACK_REWARD_NGN);
    expect(webReferrals.FALLBACK_FUNDING_THRESHOLD_NGN).toBe(
      mobReferrals.FALLBACK_FUNDING_THRESHOLD_NGN,
    );
  });

  it("formatNgn renders identically", () => {
    for (const n of [0, 1, 500, 1000, 1500.5, 250000, 1234567]) {
      expect(webReferrals.formatNgn(n), String(n)).toBe(mobReferrals.formatNgn(n));
    }
  });

  it("every copy helper produces the same string", () => {
    const reward = 500;
    const threshold = 1000;

    expect(webReferrals.rewardHeadline(reward)).toBe(mobReferrals.rewardHeadline(reward));
    expect(webReferrals.qualifyingCriteria(threshold)).toBe(
      mobReferrals.qualifyingCriteria(threshold),
    );
    expect(webReferrals.paidTotalLabel(2500)).toBe(mobReferrals.paidTotalLabel(2500));
    expect(webReferrals.howItWorksSteps(reward, threshold)).toEqual(
      mobReferrals.howItWorksSteps(reward, threshold),
    );
    expect(webReferrals.payoutExplainer(reward, threshold)).toBe(
      mobReferrals.payoutExplainer(reward, threshold),
    );
  });

  it("referralDisplay derives the same figures from the same payload", () => {
    const PAYLOADS = [
      undefined,
      null,
      {},
      { code: "PULSE123", totalReferred: 0, qualified: 0, rewardNgn: 500 },
      { code: "PULSE123", totalReferred: 5, qualified: 3, earnedNgn: 1500, rewardNgn: 500 },
      { code: "PULSE123", totalReferred: 2, qualified: 2, earnedNgn: 0, rewardNgn: 500 },
    ];

    for (const info of PAYLOADS) {
      expect(webReferrals.referralDisplay(info as any)).toEqual(
        mobReferrals.referralDisplay(info as any),
      );
    }
  });

  it("reviewNotice says the same thing, or nothing, on both", () => {
    for (const d of [
      { earned: 0, earnedNgn: 0 },
      { earned: 3, earnedNgn: 1500 },
      { earned: 1, earnedNgn: 0 },
    ]) {
      expect(webReferrals.reviewNotice(d as any)).toBe(mobReferrals.reviewNotice(d as any));
    }
  });
});
