/**
 * Web and mobile answer the same question the same way.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS FILE EXISTS
 * ─────────────────────────────────────────────────────────────────────────────
 * Five modules exist TWICE in this repo, once per client, as deliberate copies:
 *
 *     pulsepay-web/src/lib/        pulsepay-mobile/lib/
 *     ─────────────────────        ────────────────────
 *     transactions.ts        ↔     transactionsLogic.ts
 *     errors.ts              ↔     errors.ts
 *     affordability.ts       ↔     affordability.ts
 *     discountLogic.ts       ↔     discountLogic.ts
 *     amountInput.ts         ↔     amountInput.ts
 *     referralsLogic.ts      ↔     referralsLogic.ts
 *
 * They are copies rather than a shared workspace package for a real reason — a `lib/*`
 * package that both clients import has to be free of `Intl`, of platform storage, and of
 * anything Hermes ships only partially, and several of these modules are not. But nothing
 * held the copies to each other, and every one of them decides something a customer reads:
 * which direction a transaction went, whether they can afford a bill, what an error says.
 *
 * The drift this catches is invisible in either file on its own. That is the whole point.
 *
 * ## Behavioural, not textual
 *
 * These import BOTH implementations and run them against one shared table of cases. A
 * source-text comparison would be easier and would be wrong: the copies legitimately differ
 * in ways that do not affect the answer, and a test that forbade those differences would
 * teach the next reader to delete the assertion rather than fix the drift.
 *
 * The sanctioned differences, asserted explicitly at the bottom so they stay sanctioned:
 *
 *   · `TxMeta.icon` is a React component on web and a Feather icon NAME on mobile. Only the
 *     classification travels — label, category, direction, internal.
 *   · `checkAffordability` accepts a STRING balance on web, because `/api/wallet` serialises
 *     `balance` from a Postgres `numeric` and the browser receives `"19000.00"`. That is a
 *     superset of mobile's contract, not a disagreement.
 *   · `discountBadge` reads "Save ₦20" on mobile and "₦20 off" on web — and is DEAD on both,
 *     so it is deliberately NOT held to parity. See the note on that test.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

// ── web ──
import * as webTx from "@/lib/transactions";
import * as webErrors from "@/lib/errors";
import * as webAfford from "@/lib/affordability";
import * as webDiscount from "@/lib/discountLogic";
import * as webAmount from "@/lib/amountInput";
import * as webReferrals from "@/lib/referralsLogic";

// ── mobile ──
import * as mobTx from "../../../pulsepay-mobile/lib/transactionsLogic";
import * as mobErrors from "../../../pulsepay-mobile/lib/errors";
import * as mobAfford from "../../../pulsepay-mobile/lib/affordability";
import * as mobDiscount from "../../../pulsepay-mobile/lib/discountLogic";
import * as mobAmount from "../../../pulsepay-mobile/lib/amountInput";
import * as mobReferrals from "../../../pulsepay-mobile/lib/referralsLogic";

const REPO = path.resolve(process.cwd(), "../..");

// ─────────────────────────────────────────────────────────────────────────────
// classifyTransaction
// ─────────────────────────────────────────────────────────────────────────────

const MY_WALLET = 42;

/**
 * Rows chosen to reach every branch of the resolution order: the type map, then the
 * `direction` column, then which side of the row this wallet sits on.
 */
const TX_ROWS: Array<{ label: string; row: Record<string, unknown> }> = [
  // Mapped types — the trustworthy path.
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

  // Unmapped type, resolved by the direction column.
  { label: "unknown + CREDIT", row: { type: "mystery_credit", direction: "CREDIT", amount: "1" } },
  { label: "unknown + DEBIT", row: { type: "mystery_debit", direction: "DEBIT", amount: "1" } },
  { label: "unknown + lowercase credit", row: { type: "x", direction: "credit", amount: "1" } },

  // Unmapped AND no direction — falls through to the wallet sides. The historic-row case,
  // and the one the server's `categorise` was written because clients got wrong.
  { label: "no direction, credited to me", row: { type: "zzz", toWalletId: MY_WALLET, fromWalletId: 7 } },
  { label: "no direction, debited from me", row: { type: "zzz", fromWalletId: MY_WALLET, toWalletId: 7 } },
  { label: "no direction, both sides mine", row: { type: "zzz", fromWalletId: MY_WALLET, toWalletId: MY_WALLET } },

  // Degenerate rows. A null type must not throw on either platform.
  { label: "null type", row: { type: null, amount: null } },
  { label: "empty type", row: { type: "", amount: "0" } },
  { label: "whitespace + mixed case type", row: { type: "  AirTime  ", direction: "DEBIT" } },
];

describe("classifyTransaction agrees on both platforms", () => {
  it.each(TX_ROWS)("$label", ({ row }) => {
    const w = webTx.classifyTransaction(row as any, MY_WALLET);
    const m = mobTx.classifyTransaction(row as any, MY_WALLET);

    /*
     * `icon` is excluded on purpose: web returns a lucide COMPONENT and mobile a Feather
     * icon NAME. Everything a customer reads or that feeds a total is compared.
     */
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
    // Reachable before /api/wallet resolves. Neither may throw, and they must agree.
    for (const { row } of TX_ROWS) {
      const w = webTx.classifyTransaction(row as any, null);
      const m = mobTx.classifyTransaction(row as any, null);
      expect(w.direction).toBe(m.direction);
      expect(w.category).toBe(m.category);
      expect(w.label).toBe(m.label);
    }
  });

  it("the internal set is identical, because it decides what is excluded from totals", () => {
    /*
     * Wallet↔card and wallet↔vault moves are the customer's own money changing pocket.
     * If one platform counted them and the other did not, the same account would report
     * different spending on a phone and in a browser — which is the exact bug the Money
     * page was just fixed for.
     */
    const internalOn = (classify: (r: any, w: number) => { internal?: boolean }) =>
      TX_ROWS.filter(({ row }) => classify(row, MY_WALLET).internal).map((r) => r.label).sort();

    expect(internalOn(webTx.classifyTransaction)).toEqual(internalOn(mobTx.classifyTransaction));
    // Guard against both being trivially empty, which would make the test vacuous.
    expect(internalOn(webTx.classifyTransaction).length).toBeGreaterThan(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// isSettled — and the server, which is the definition that actually counts
// ─────────────────────────────────────────────────────────────────────────────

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
    /*
     * The direction that matters. The server's `SETTLED_TRANSACTION_STATUSES` in
     * `api-server/src/fin/categorise.ts` is what every total a customer is shown is built
     * from. A client counting a status the server ignores would show spending the ledger
     * does not agree with; the reverse is merely incomplete.
     *
     * Read from the server source as text rather than imported: `categorise.ts` imports
     * `../ai/finContext.js`, and the `.js`-extension ESM style does not resolve under web's
     * vitest. Reading it means this test still fails if that list is edited.
     */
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
    /*
     * Deliberately asserted rather than fixed. The server also settles `complete` and
     * `settled`; the clients do not. That is currently unreachable — `markTx` normalises
     * every provider value to `completed` before any write, so `completed` is the only
     * status ever persisted — and BOTH client copies are now dead for totals anyway (the
     * Money pages read `/api/money/summary`, and nothing else calls these).
     *
     * Pinned so the gap is a known quantity. If someone widens a client past the server,
     * the test above fails; if someone narrows the server, this one does.
     */
    expect(webTx.isSettled({ status: "complete" } as any)).toBe(false);
    expect(webTx.isSettled({ status: "settled" } as any)).toBe(false);
    expect(mobTx.isSettled({ status: "complete" } as any)).toBe(false);
    expect(mobTx.isSettled({ status: "settled" } as any)).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// checkAffordability
// ─────────────────────────────────────────────────────────────────────────────

describe("checkAffordability agrees on both platforms", () => {
  /** `[payable, balance]`, over the domain BOTH accept: numbers. */
  const CASES: Array<[number | null | undefined, number | null | undefined]> = [
    [1000, 5000],
    [5000, 5000],
    [5001, 5000],
    // The case the whole module exists for: a package that "fits" but whose fee-inclusive
    // total does not. 20750 + 200 against 20800.
    [20950, 20800],
    [20750, 20800],
    [0, 5000],
    [-5, 5000],
    [1000, 0],
    // Kobo precision — float subtraction is why both go through integer kobo.
    [0.1 + 0.2, 0.3],
    [1000.005, 1000.01],
    [19000.01, 19000],
    // Unknowns. A balance we do not have is not a balance of zero.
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
    /*
     * A SUPERSET, not a divergence. `/api/wallet` serialises `balance` from a Postgres
     * `numeric`, so the browser receives `"19000.00"`. Mobile's `api.ts` coerces before the
     * value reaches this function, so it never sees the string form.
     *
     * The important half is the second assertion: the string must produce the SAME verdict
     * as the number, or web's extra tolerance would itself be a source of drift.
     */
    expect(webAfford.checkAffordability("20950", "20800")).toEqual(
      mobAfford.checkAffordability(20950, 20800),
    );
    expect(webAfford.checkAffordability("1000.00", "5000.00")).toEqual(
      mobAfford.checkAffordability(1000, 5000),
    );
  });

  it("a non-numeric string is unknown on web, not zero", () => {
    // The whole point of `coerce` returning null: "" or "abc" must not become a ₦0 balance
    // that reports every payment as unaffordable.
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

// ─────────────────────────────────────────────────────────────────────────────
// quoteDiscount
// ─────────────────────────────────────────────────────────────────────────────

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

    // The clamps. A discount must never reach the face value: a zero payable is a free
    // purchase and a negative debit is a credit.
    { label: "discount exceeds face", input: { kind: "cable", faceValue: 50, biller: "DSTV", rules: RULES } },
    { label: "discount equals face", input: { kind: "cable", faceValue: 100, biller: "DSTV", rules: RULES } },
    { label: "percent over 100", input: { kind: "airtime", faceValue: 1000, biller: "MTN", rules: { airtime: { MTN: 250 } } } },

    // Malformed input must yield "no discount", not an error.
    { label: "zero face", input: { kind: "airtime", faceValue: 0, biller: "MTN", rules: RULES } },
    { label: "negative face", input: { kind: "airtime", faceValue: -100, biller: "MTN", rules: RULES } },
    { label: "NaN face", input: { kind: "airtime", faceValue: NaN, biller: "MTN", rules: RULES } },
    { label: "no rules at all", input: { kind: "airtime", faceValue: 1000, biller: "MTN" } },
    { label: "empty rules", input: { kind: "data", faceValue: 1000, planId: "x", rules: {} } },

    // Kobo rounding on a percentage that does not divide evenly.
    { label: "rounding", input: { kind: "airtime", faceValue: 333.33, biller: "AIRTEL", rules: RULES } },
  ];

  it.each(CASES)("$label", ({ input }) => {
    expect(webDiscount.quoteDiscount(input)).toEqual(mobDiscount.quoteDiscount(input));
  });

  it("discountBadge is deliberately NOT held to parity", () => {
    /*
     * The wordings differ — mobile "Save ₦20", web "₦20 off" — and forcing them to agree
     * would be the wrong fix, because BOTH functions are dead:
     *
     *   · No web module imports `discountBadge` at all.
     *   · No mobile SCREEN imports it either, and two mobile tests actively forbid it
     *     (`utilityFee.test.ts` and `billScreenGating.test.ts` both assert screens do not
     *     call it), because badges are now built from the server's own `payable` /
     *     `discount` / `discountPercent` rather than re-priced on the client.
     *
     * The live web badge is `planPricing` in `components/DataBundlePicker.tsx`, which
     * already says "Save …". So the wording a customer actually sees does agree. Asserting
     * parity on the dead pair would imply they are supposed to be used.
     *
     * This test documents that and pins the one thing worth pinning: they are still dead.
     */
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

// ─────────────────────────────────────────────────────────────────────────────
// amountInput — the formatter behind CurrencyInput on both platforms
// ─────────────────────────────────────────────────────────────────────────────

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
    /*
     * The load-bearing case for a controlled field: the input DISPLAYS "100,000" and hands
     * that string back on the next change. Without stripping its own separators the digits
     * would be dropped one edit at a time.
     */
    for (const raw of ["100000", "1234567.89", "20000"]) {
      const grouped = webAmount.groupAmountInput(raw);
      expect(webAmount.sanitiseAmountInput(grouped)).toBe(raw);
      expect(mobAmount.sanitiseAmountInput(grouped)).toBe(raw);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// errors
// ─────────────────────────────────────────────────────────────────────────────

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
    // Over 180 characters: almost always a log rather than copy, so both fall back.
    { label: "very long message", error: new Error("x".repeat(200)) },
    // Internal-looking strings must never reach a customer.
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
    /*
     * The BEHAVIOURAL form of the check, over the UNION of both lists.
     *
     * `DYNAMIC_MESSAGE_CODES` itself does nothing at runtime — both docblocks say so. It names
     * the codes whose message must NOT be given static copy in `CODE_MESSAGES`, because they
     * interpolate figures only the server knows: the naira still owed on a reversed
     * withdrawal, which currency a card is held in, how much of an hourly allowance is left.
     *
     * So comparing the two LISTS would be a documentation assertion. What matters is that
     * neither platform has quietly shadowed one of these codes with a fixed string — which
     * would replace the customer's specific, actionable sentence with a generic one on that
     * platform only. Taking the union means a code listed on one side still gets checked on
     * both.
     */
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
    /*
     * Asserted only AFTER the behavioural test above, and it is the weaker claim of the two.
     *
     * Web's list was missing the six card-withdrawal codes that mobile had — RECOVERY_RESTRICTED,
     * CURRENCY_MISMATCH, WITHDRAWAL_ALREADY_PENDING, WITHDRAWAL_UNDER_REVIEW, PROCEEDS_TOO_SMALL
     * and CARD_FROZEN — even though web has the same Withdraw screen and the server returns
     * them to whichever client asked. Behaviour was identical (neither had shadowed them), so
     * nothing was broken yet. But the list's whole job is to warn the next person, and a list
     * that is missing half its entries cannot do that.
     */
    expect([...webErrors.DYNAMIC_MESSAGE_CODES].sort()).toEqual(
      [...mobErrors.DYNAMIC_MESSAGE_CODES].sort(),
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// referralsLogic — copy a customer reads, and the money in it
// ─────────────────────────────────────────────────────────────────────────────

describe("referral copy and figures agree on both platforms", () => {
  it("the fallbacks are the same numbers", () => {
    // These are what render when `/api/referrals` has not answered. Two different
    // fallbacks would advertise two different reward amounts for the same programme.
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
