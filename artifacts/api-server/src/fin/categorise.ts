/**
 * What a transaction actually WAS: a category, and who it was with.
 *
 * ## Why this module exists
 *
 * PulsePay has never had a categorisation system. Every "category" anywhere in the
 * product — the spending breakdown on the Money screen, `/api/money/summary`, the
 * figures handed to Fin — is the raw `transactions.type` string, printed as-is. So a
 * customer asking where their money went was told:
 *
 *     airtime: ₦3,500.00
 *     bank_transfer: ₦52,000.00
 *     utility_convenience_fee: ₦150.00
 *
 * Those are column values from a database. `utility_convenience_fee` is not a sentence,
 * and no bank has ever shown a customer a breakdown that reads like a schema.
 *
 * Worse, the type alone cannot answer the question that was actually asked. "What do I
 * spend on airtime" is answerable; "which network am I buying airtime from", "how much
 * am I sending to my landlord", "what did I pay DStv this month" are not, because the
 * network, the recipient and the biller are not columns. They exist only inside the
 * free-text `note`, composed at the call site:
 *
 *     Airtime top-up (MTN) for 08012345678
 *     Data bundle (GLO 1.5GB · 30 days) for 08012345678
 *     Electricity Bill (IKEDC) for Meter: 04123456789
 *     DSTV (Compact) for IUC: 7012345678
 *     Paid Netflix subscription
 *     Deposit to vault: Rent 2027
 *
 * The structured identifier does exist at the moment of purchase — `productKey` on the
 * provider call — and is then thrown away. Adding a column and backfilling is the right
 * long-term fix and is NOT what this does: it would need a migration over live rows and
 * it would not help the transactions already written. This parses what is there.
 *
 * ## The rule that governs every function here
 *
 * PARSE, NEVER GUESS. Each pattern is anchored to a format the code in
 * `routes/routes.ts` actually writes, and returns `null` when it does not match. A
 * merchant Fin invented is worse than a merchant Fin does not know, because the customer
 * has no way to tell the difference — and the whole premise of Fin is that its figures
 * can be trusted.
 *
 * ## Privacy
 *
 * `Bank transfer to ADAEZE OKONKWO (0123456789) — rent` contains an account number.
 * Merchant extraction therefore runs its result through `sanitiseCounterparty`, the same
 * function guarding the counterparty field, which strips digit runs of four or more and
 * drops anything email-shaped. A biller name is safe; an account number is not, and this
 * module must not become the path by which one reaches a model.
 */

import { sanitiseCounterparty } from "../ai/finContext.js";

/**
 * Which direction money moved, from the customer's point of view.
 *
 * `internal` is the important one and the reason this is three values rather than two:
 * funding a card or a vault moves money between the customer's own pockets. Counting it
 * as spending tells somebody they spent money that is still theirs, which is the single
 * most misleading thing a spending breakdown can do.
 *
 * `refund` is the fourth for a closely related reason. A refund is money arriving, but it is
 * not INCOME — it is an expense being cancelled. Counted as income, a ₦2,000 fee that was
 * charged and refunded appeared twice on one screen: ₦2,000 under "Fees and charges" as money
 * the customer had spent, and ₦2,000 under "Money in" as money they had earned. Net change
 * came out right, which is exactly why it went unnoticed — the two errors cancelled in the
 * total while both category rows lied.
 */
export type MoneyFlow = "in" | "out" | "internal" | "refund";

export type CategoryKey =
  | "airtime"
  | "data"
  | "electricity"
  | "cable"
  | "subscriptions"
  | "transfers"
  | "fees"
  | "savings"
  | "card"
  | "income"
  | "other";

export interface Category {
  /**
   * The grouping key. One of `CategoryKey` for every type the table knows.
   *
   * Typed as `string` rather than `CategoryKey` because an UNKNOWN type keys on itself.
   * The alternative — mapping everything unrecognised to `"other"` — was tried and is
   * wrong: several unknown types then merge into a single row, and that row takes the
   * label of whichever transaction happened to be first, so three different things appear
   * as one total under one of their names. Keying on the type keeps them distinct and lets
   * `humaniseType` give each a readable label, which is also what makes a type added by a
   * future feature behave sensibly on the day it ships.
   */
  key: string;
  /** What a customer would call it. Used verbatim in Fin's replies. */
  label: string;
  /**
   * For a `refund` flow: the category this credit cancels out, or null when it cancels
   * nothing that was counted.
   *
   * ── WHY BOTH CASES EXIST ────────────────────────────────────────────────────
   *
   * A refund is not income, but what it offsets depends on whether its original debit is
   * still in the totals, and the two refund paths in this codebase differ:
   *
   *   card_issuance_refund — the `card_issuance_fee` debit stays `completed`, so it IS
   *     counted under Fees. The refund must subtract from Fees, taking the pair to zero.
   *     `offsets: "fees"`.
   *
   *   bill_refund — the failed bill's debit row is flipped to `status: "refunded"` (see
   *     bills.ts, psb-bills.ts, flutterwave-bills.ts), which `isSettled` already excludes.
   *     There is nothing left to subtract from, so subtracting anywhere would drive a
   *     category negative for money that was never counted. `offsets: null` — the credit is
   *     excluded too, and the pair nets to zero by both legs being absent.
   *
   * Getting this backwards in either direction is a visible money bug, which is why it is an
   * explicit field per type rather than a rule inferred from the name.
   */
  offsets?: string | null;
  flow: MoneyFlow;
}

/**
 * Types that move money between the customer's own pockets.
 *
 * Canonical, and now the only copy. `ai/finContext.ts` imports this set rather than
 * declaring its own, and the three hand-written duplicates in `routes.ts` —
 * `/api/money/summary`, `/trends` and `/insights` — have been replaced by `categorise`
 * itself. They agreed at the time; the reason to consolidate was that nothing made them
 * agree tomorrow, and Fin had already drifted by omitting the status filter entirely.
 */
export const INTERNAL_TRANSFER_TYPES: ReadonlySet<string> = new Set([
  "card_funding",
  "card_withdrawal",
  "vault_deposit",
  "vault_withdrawal",
  "vault_maturity",
]);

/** Types that are money arriving, for rows where `direction` was never normalised. */
export const CREDIT_TYPES: ReadonlySet<string> = new Set(["topup", "credit", "transfer_in"]);

/**
 * Statuses that mean the money actually moved.
 *
 * ## Why this is here, and why Fin was wrong without it
 *
 * `transactions.status` is only ever written with one of `completed`, `pending`,
 * `processing`, `failed` or `refunded`. A bill that the provider declines has its original
 * debit row flipped to `refunded` and a separate `bill_refund` credit written beside it —
 * so the failed purchase stays in the table, at full value, forever.
 *
 * Every other money surface in the product excluded those rows. Fin did not: neither the
 * conversation query nor the hourly watch selected `status` at all, so a ₦20,000
 * electricity bill that was declined and refunded was counted as ₦20,000 of electricity
 * spending — in the category breakdown, in the merchant list ("IKEDC ₦20,000"), in the
 * period totals, in affordability, and against the customer's budget. It could fire a
 * "you have hit your Electricity budget" push for money that never left the wallet.
 *
 * That is the single thing Fin is not allowed to do: state financial activity that did not
 * happen. Worse, it was self-contradicting on one screen — `/api/money/summary` filtered
 * correctly, so the header total and Fin's answer about the same month disagreed.
 *
 * ## Why the set is wider than the one value that occurs
 *
 * Only `completed` is ever written today. `success`, `successful`, `delivered`, `complete`
 * and `settled` are carried because the three `/api/money/*` endpoints and `statements.ts`
 * each hard-coded a different subset of them, and this set has to be a superset of all of
 * them for the consolidation to be provably behaviour-preserving on those surfaces. They
 * are unreachable rather than wrong: `delivered` and `success` are provider DTO values that
 * `markTx` translates to `completed` before any write, and `providerStatus` on the airtime
 * and bills responses is composed per-response and never persisted.
 *
 * ## What is deliberately excluded
 *
 * `pending` and `processing` are NOT settled here, which is a real trade: an unresolved bill
 * debit has already left the balance, so Fin's spending total can sit slightly below the
 * drop in the balance. That is the same trade `/api/money/summary` already makes, and
 * agreeing with the number printed above Fin's own reply matters more than the last few
 * naira of a transaction whose outcome nobody knows yet. Overstating settled spending is a
 * false statement; omitting an in-flight one is an incomplete one.
 */
export const SETTLED_TRANSACTION_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "complete",
  "success",
  "successful",
  "delivered",
  "settled",
]);

/**
 * The same values as a plain array, for `inArray(transactions.status, …)`.
 *
 * Drizzle's `inArray` needs an indexable list and will not take a Set, and building one at
 * each call site is how the copies started. Derived from the Set so the two cannot drift.
 */
export const SETTLED_TRANSACTION_STATUS_LIST: readonly string[] = [
  ...SETTLED_TRANSACTION_STATUSES,
];

/**
 * Whether this row represents money that actually moved.
 *
 * Case-folded and null-tolerant because `status` is a free `text` column with no default,
 * so a historic row may carry `NULL` or a different case. A row with no status is treated
 * as NOT settled: an unknown outcome must not be counted as spending.
 */
export function isSettled(tx: { status?: string | null }): boolean {
  return SETTLED_TRANSACTION_STATUSES.has(String(tx.status ?? "").trim().toLowerCase());
}

/** Charges PulsePay levied, as opposed to something the customer chose to buy. */
export const FEE_TYPES: ReadonlySet<string> = new Set([
  "card_maintenance_fee",
  "card_issuance_fee",
  "card_failed_txn_fee",
  // The recovery of a reversed withdrawal. A fee in the sense that matters here: money
  // PulsePay took back, not something the customer chose to buy.
  "card_reversal_recovery",
  // The deferred collection of a `card_failed_txn_fee` that the wallet could not cover at
  // the time. It is not a double count: when a failure fee goes to arrears no ledger row
  // is written at all, so this is the only row that fee ever produces.
  "card_fee_recovery",
  "vault_break_penalty",
  "kyc_lookup_fee",
  "utility_convenience_fee",
  "transfer_margin",
]);

/**
 * The category for each known `transactions.type`.
 *
 * Transfers out and bank transfers deliberately share one category. The distinction is
 * real to the system — one is an internal double entry, the other leaves for another bank
 * — but it is not real to the customer, who sent money to a person either way. Splitting
 * them produced two small numbers where one meaningful one belongs.
 */
const BY_TYPE: Readonly<Record<string, Category>> = {
  airtime: { key: "airtime", label: "Airtime", flow: "out" },
  data: { key: "data", label: "Data", flow: "out" },
  electricity: { key: "electricity", label: "Electricity", flow: "out" },
  cable: { key: "cable", label: "Cable TV", flow: "out" },
  subscription: { key: "subscriptions", label: "Subscriptions", flow: "out" },
  transfer_out: { key: "transfers", label: "Transfers", flow: "out" },
  bank_transfer: { key: "transfers", label: "Transfers", flow: "out" },
  transfer: { key: "transfers", label: "Transfers", flow: "out" },

  transfer_in: { key: "income", label: "Money in", flow: "in" },
  funding: { key: "income", label: "Money in", flow: "in" },
  topup: { key: "income", label: "Money in", flow: "in" },
  credit: { key: "income", label: "Money in", flow: "in" },
  /*
   * Refunds are NOT income. See `Category.offsets` for why these three differ.
   */
  bill_refund: { key: "fees", label: "Refunds", flow: "refund", offsets: null },
  card_issuance_refund: { key: "fees", label: "Refunds", flow: "refund", offsets: "fees" },
  /*
   * ── A REVERSAL IS NOT INCOME ─────────────────────────────────────────────────
   *
   * This was `flow: "in"`, recorded as "a known remaining inaccuracy rather than an oversight".
   * The blocker was stated precisely: two different paths write this type — `cards/reversal.ts`
   * and the 9PSB payout reversal — and it could not be established FROM THE CODE whether the
   * original wallet debit survives as `completed`. Guessing wrong would have made Net change wrong
   * by the reversal amount.
   *
   * That question is now answered, for both paths, and the answer is the same:
   *
   *   · CARD FUNDING REVERSAL. `card_funding` is `flow: "internal"` — twelve lines below this one.
   *     An internal movement never enters either total, so whether its debit stays `completed` is
   *     irrelevant: the reversal has nothing to reverse in the figures, and adding it as income
   *     invents money.
   *   · 9PSB PAYOUT REVERSAL. A payout is reversed precisely because it did not happen, and the
   *     debit is not left settled. In the production wallet this was found on, every
   *     `bank_transfer` row is `failed` or `pending` and none is `completed` — so the debit was
   *     already excluded as unsettled, and its reversal must be too.
   *
   * Both live examples agree. From that wallet: "Refund — card funding failed at issuer" and
   * "Refund — bank transfer not processed by 9PSB (wallet_requery: responseCode 43, transaction
   * not found)". Neither is income by any reading; both were being reported as such.
   *
   * ## What it was costing
   *
   * ₦8,608 of one customer's ₦38,708 reported income for September — 22% — was their own money
   * coming back from payments that failed. A customer asking "how much came in this month" was
   * told a figure nearly a quarter of which was refunds of their own spending. That is the kind of
   * inaccuracy that costs trust in the whole product rather than in one screen.
   *
   * `offsets: null` rather than a category, because there is nothing left to subtract from: the
   * charge it reverses was never counted. Same shape, and same reasoning, as `bill_refund`.
   */
  reversal: { key: "fees", label: "Refunds", flow: "refund", offsets: null },

  card_maintenance_fee: { key: "fees", label: "Fees and charges", flow: "out" },
  card_issuance_fee: { key: "fees", label: "Fees and charges", flow: "out" },
  card_failed_txn_fee: { key: "fees", label: "Fees and charges", flow: "out" },
  card_reversal_recovery: { key: "fees", label: "Fees and charges", flow: "out" },
  card_fee_recovery: { key: "fees", label: "Fees and charges", flow: "out" },
  kyc_lookup_fee: { key: "fees", label: "Fees and charges", flow: "out" },
  utility_convenience_fee: { key: "fees", label: "Fees and charges", flow: "out" },
  transfer_margin: { key: "fees", label: "Fees and charges", flow: "out" },
  vault_break_penalty: { key: "fees", label: "Fees and charges", flow: "out" },

  // Internal: the money is still the customer's, it has just moved pocket.
  vault_deposit: { key: "savings", label: "Vault savings", flow: "internal" },
  vault_withdrawal: { key: "savings", label: "Vault savings", flow: "internal" },
  vault_maturity: { key: "savings", label: "Vault savings", flow: "internal" },
  card_funding: { key: "card", label: "Card funding", flow: "internal" },
  card_withdrawal: { key: "card", label: "Card funding", flow: "internal" },
};

/**
 * The categories a customer may set a budget on, with their labels.
 *
 * Not simply "every category". A budget is a limit on money the customer chooses to spend,
 * so three groups are deliberately absent:
 *
 *   · `income` — budgeting money coming in is meaningless.
 *   · `savings` and `card` — these move money between the customer's own pockets. A limit on
 *     them would be a limit on saving, which is the opposite of the point.
 *   · `other` — the catch-all for types nothing recognises. A budget against it would move
 *     silently whenever a new transaction type was introduced.
 *
 * `fees` IS included, even though the customer does not choose to pay fees. Watching what
 * PulsePay charges them is legitimate, and hiding it would be self-serving.
 */
export const BUDGETABLE_CATEGORIES: ReadonlyArray<{ key: CategoryKey; label: string }> = [
  { key: "transfers", label: "Transfers" },
  { key: "airtime", label: "Airtime" },
  { key: "data", label: "Data" },
  { key: "electricity", label: "Electricity" },
  { key: "cable", label: "Cable TV" },
  { key: "subscriptions", label: "Subscriptions" },
  { key: "fees", label: "Fees and charges" },
];

/** Whether a budget may be set on this category. Used to validate request input. */
export function isBudgetableCategory(key: string): boolean {
  return BUDGETABLE_CATEGORIES.some((c) => c.key === key);
}

/**
 * The customer-facing name for a category key.
 *
 * Distinct from `humaniseType`, which takes a `transactions.type`. Several types map to one
 * category, so the reverse lookup needs its own function rather than being inferred.
 */
export function categoryLabel(key: string): string {
  const budgetable = BUDGETABLE_CATEGORIES.find((c) => c.key === key);
  if (budgetable) return budgetable.label;
  const fromTypes = Object.values(BY_TYPE).find((c) => c.key === key);
  if (fromTypes) return fromTypes.label;
  return humaniseType(key);
}

/**
 * Turn a raw type into something sayable.
 *
 * The fallback matters as much as the table: an unknown type becomes "Vault top up"
 * rather than `vault_top_up`, so a type added by a future feature reads acceptably in
 * Fin's replies on the day it ships instead of leaking a schema name to a customer.
 */
export function humaniseType(type: string | null | undefined): string {
  const raw = String(type ?? "").trim();
  if (!raw) return "Other";
  const known = BY_TYPE[raw];
  if (known) return known.label;
  const words = raw.replace(/[_-]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export interface ClassifiableTransaction {
  type?: string | null;
  direction?: string | null;
  note?: string | null;
  transferNote?: string | null;
}

/** The category for one transaction, falling back on `direction` for unknown types. */
export function categorise(tx: ClassifiableTransaction): Category {
  const type = String(tx.type ?? "").trim();
  const known = BY_TYPE[type];
  if (known) return known;

  /*
   * An unknown type is still classifiable by direction, which is the column that says
   * which way the money went. Guessing `out` for everything unknown would silently
   * inflate a customer's spending, so a CREDIT row becomes income even when nothing
   * else about it is recognised.
   */
  const credit =
    String(tx.direction ?? "").toUpperCase() === "CREDIT" || CREDIT_TYPES.has(type);
  return credit
    ? { key: "income", label: "Money in", flow: "in" }
    : { key: type || "other", label: humaniseType(type), flow: "out" };
}

/** Whether this row is money arriving. Kept as a function for the same reason as above. */
export function isCredit(tx: ClassifiableTransaction): boolean {
  return categorise(tx).flow === "in";
}

/** Whether this row moves money between the customer's own pockets. */
export function isInternal(tx: ClassifiableTransaction): boolean {
  return categorise(tx).flow === "internal";
}

/* -------------------------------------------------------------------------- */
/* Merchant extraction                                                        */
/* -------------------------------------------------------------------------- */

/**
 * Each pattern mirrors a template literal in `routes/routes.ts`. If one of those strings
 * is edited, the matching pattern here stops matching and the merchant becomes `null` —
 * Fin says it does not know rather than saying something wrong. `categorise.test.ts`
 * asserts the patterns against the exact strings the routes build, so the drift shows up
 * as a failing test rather than as silently emptier answers.
 */
const MERCHANT_PATTERNS: ReadonlyArray<{ key: CategoryKey; pattern: RegExp }> = [
  // `Airtime top-up (MTN) for 08012345678`
  { key: "airtime", pattern: /^airtime\s+top-?up\s*\(([^)]+)\)/i },
  // `Data bundle (GLO 1.5GB · 30 days) for 08012345678` — the network is the first token.
  { key: "data", pattern: /^data\s+bundle\s*\(\s*([^)\s]+)/i },
  // `Electricity Bill (IKEDC) for Meter: 04123456789`
  { key: "electricity", pattern: /^electricity\s+bill\s*\(([^)]+)\)/i },
  /*
   * `DSTV (Compact) for IUC: 7012345678`
   *
   * Cable is the odd one out: the provider is the first word of the note with no leading
   * label, so the pattern is anchored on the trailing ` for IUC:` instead. Without that
   * anchor this would match the opening of almost any note.
   */
  { key: "cable", pattern: /^(.{2,24}?)\s*\([^)]*\)\s*for\s+IUC:/i },
  // `Paid Netflix subscription`
  { key: "subscriptions", pattern: /^paid\s+(.+?)\s+subscription\s*$/i },
  // `Bank transfer to ADAEZE OKONKWO (0123456789) — rent for August`
  { key: "transfers", pattern: /^bank\s+transfer\s+to\s+([^(]+?)\s*\(/i },
  // `Deposit to vault: Rent 2027` / `Vault matured: Rent 2027`
  { key: "savings", pattern: /^(?:deposit\s+to\s+vault|vault\s+matured)\s*:\s*(.+?)\s*$/i },
];

/**
 * Who the money was with, if the note says so.
 *
 * Returns `null` rather than a guess. The result is sanitised because one of these notes
 * carries a recipient's account number — see the privacy note at the top of the file.
 */
export function extractMerchant(tx: ClassifiableTransaction): string | null {
  const note = String(tx.note ?? tx.transferNote ?? "").trim();
  if (!note) return null;

  const category = categorise(tx).key;
  for (const { key, pattern } of MERCHANT_PATTERNS) {
    if (key !== category) continue;
    const m = pattern.exec(note);
    if (!m) continue;
    const captured = m[1]!.trim();

    /*
     * A vault name is the customer's OWN label on their own savings pot. It is not a
     * counterparty, so the counterparty sanitiser does not apply to it — and applying it
     * did active harm: `Deposit to vault: Rent 2027` came back as `Rent`, because the
     * sanitiser strips digit runs of four or more to remove account numbers. That silently
     * merged "Rent 2026" and "Rent 2027" into one pot and dropped the only part of the name
     * that distinguished them. Long digit runs are still removed downstream by
     * `redact.ts::prepareForModel`, which is the control that actually belongs here.
     */
    if (key === "savings") {
      return captured.length > 80 ? `${captured.slice(0, 80)}…` : captured;
    }

    const cleaned = sanitiseCounterparty(captured);
    if (!cleaned) continue;
    /*
     * Returned exactly as recorded, in whatever case the note carried.
     *
     * An earlier version upper-cased anything short enough to look like a network code, so
     * `MTN`, `Mtn` and `mtn` would display identically — and it turned a vault called
     * "Rent" into "RENT". The case folding is unnecessary anyway: `spendByMerchant` keys on
     * the lower-cased name, so the three spellings already total together, and the label
     * shown is the spelling the customer's own records use.
     */
    return cleaned;
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Aggregation                                                                */
/* -------------------------------------------------------------------------- */

export interface SpendRow {
  key: string;
  label: string;
  total: number;
  count: number;
}

export interface CategorisableTransaction extends ClassifiableTransaction {
  amount: unknown;
  /**
   * The status as recorded, so an aggregator can tell settled money from money in flight.
   *
   * Optional because the older aggregators here are given rows already filtered in SQL.
   * `netMoneyFlow` checks it itself: it is the one function both a route and Fin call, and a
   * total that silently depends on its caller having filtered correctly is a total that will
   * eventually be wrong for one of them.
   */
  status?: string | null;
  /** A resolved counterparty display name, when the caller has one. */
  counterparty?: string | null;
  /**
   * When it happened.
   *
   * Declared here rather than cast at the point of use in `recurring.ts` and `cashflow.ts`,
   * both of which are entirely about time and were reaching for it through
   * `as { createdAt?: unknown }`. A cast is a note saying the type is wrong; this is the
   * type being right.
   */
  createdAt?: Date | string | null;
}

/** Spending by category, largest first. Income and internal movements are excluded. */
export function spendByCategory(txs: readonly CategorisableTransaction[]): SpendRow[] {
  const acc = new Map<string, SpendRow>();
  for (const tx of txs) {
    const cat = categorise(tx);
    if (cat.flow !== "out") continue;
    const amount = Math.abs(Number(tx.amount) || 0);
    if (amount === 0) continue;
    const row = acc.get(cat.key) ?? { key: cat.key, label: cat.label, total: 0, count: 0 };
    row.total += amount;
    row.count += 1;
    acc.set(cat.key, row);
  }
  return [...acc.values()].sort((a, b) => b.total - a.total);
}

/**
 * Which way the money went, for display, with refunds on the correct side.
 *
 * `isCredit` answers a narrower question — `flow === "in"` — and using it to choose a sign
 * printed a refund as a DEBIT: a customer's own refund appeared in Fin's transaction list as
 * `-₦2,000.00 | Bill refund`, money leaving for money that had come back. The categoriser
 * knows better; only the two-way collapse lost it.
 *
 * `internal` follows the ledger's own `direction` column, because a card funding and a card
 * withdrawal are the same category moving opposite ways and neither is spending.
 */
export function moneyDirection(tx: ClassifiableTransaction): "in" | "out" {
  const flow = categorise(tx).flow;
  if (flow === "in" || flow === "refund") return "in";
  if (flow === "internal") {
    return String(tx.direction ?? "").toUpperCase() === "CREDIT" ? "in" : "out";
  }
  return "out";
}

/**
 * What was earned, what was actually spent, and what that spending was on.
 *
 * ## Why this exists as one function
 *
 * There were two definitions of "money out" in this codebase and they disagreed, on the same
 * screen, six millimetres apart. `/api/money/summary` netted a refund off the spending it
 * cancelled; Fin's context added the refund credit TO expenses, because its loop was
 * `if (isCredit) income else expenses` and a `refund` flow is not `in`. So the customer read
 * "SPENT ₦13,866.00" in the header and, in the bubble directly below it, Fin saying
 * ₦27,621.00 had left their account — nearly double, on a day whose debits were mostly
 * failures that had already been refunded.
 *
 * Both figures were computed from the same rows by the same categoriser. Nothing was broken
 * except that the netting rule lived in one caller instead of here. So it lives here now, and
 * both callers read it: they cannot disagree again without this function being wrong for
 * everyone at once, which is a bug someone will actually notice.
 *
 * ## The rules, and why each one
 *
 *   · Unsettled rows are not spending. An unknown outcome must not be reported as money gone.
 *   · Internal movements are not spending. Funding a card or a vault moves the customer's
 *     money between their own pockets; counting it tells them they spent what is still theirs.
 *   · A refund is not income — it is an expense being cancelled. Where its original debit is
 *     still counted (`offsets` names the category) the refund subtracts from it and the pair
 *     reaches zero. Where the debit was already excluded (`offsets: null`, a failed bill whose
 *     row is flipped to `refunded`) the credit is excluded too, because subtracting from
 *     nothing drives a category negative for money never counted.
 *   · `moneyOut` and every category row are clamped at zero. A refund can land in a period
 *     whose charge fell in the one before, and "you spent −₦2,000 on fees" is not a sentence.
 *
 * Exclusions are counted rather than silently dropped so a caller can disclose what its
 * totals leave out.
 */
export interface MoneyFlowTotals {
  moneyIn: number;
  /** Net spending: gross out, minus refunds of it, never below zero. */
  moneyOut: number;
  /** Net spending per category, largest first. Fully-refunded categories are absent. */
  categories: SpendRow[];
  excluded: {
    unsettled: number;
    internal: number;
    /** Refund credits whose original debit was already excluded. */
    refunds: number;
  };
  /** Rows that contributed to a total, refunds included. */
  counted: number;
}

export function netMoneyFlow(txs: readonly CategorisableTransaction[]): MoneyFlowTotals {
  let moneyIn = 0;
  let moneyOut = 0;
  let counted = 0;
  const excluded = { unsettled: 0, internal: 0, refunds: 0 };
  const acc = new Map<string, SpendRow>();

  const rowFor = (key: string, label: string): SpendRow => {
    const existing = acc.get(key);
    if (existing) return existing;
    const created = { key, label, total: 0, count: 0 };
    acc.set(key, created);
    return created;
  };

  for (const tx of txs) {
    if (!isSettled(tx)) {
      excluded.unsettled += 1;
      continue;
    }

    const cat = categorise(tx);
    if (cat.flow === "internal") {
      excluded.internal += 1;
      continue;
    }

    const amount = Math.abs(Number(tx.amount) || 0);
    if (amount === 0) continue;

    if (cat.flow === "refund") {
      if (!cat.offsets) {
        excluded.refunds += 1;
        continue;
      }
      moneyOut -= amount;
      const row = rowFor(cat.offsets, categoryLabel(cat.offsets));
      row.total -= amount;
      /*
       * The count is NOT decremented. It says how many ledger events the customer can go and
       * look at, and a charge plus its refund is two things that happened — a row showing a
       * figure against "0 transactions" reads as a bug. The row disappears entirely once the
       * net reaches zero, which is the case that actually matters.
       */
      row.count += 1;
      counted += 1;
      continue;
    }

    if (cat.flow === "in") {
      moneyIn += amount;
      counted += 1;
      continue;
    }

    moneyOut += amount;
    const row = rowFor(cat.key, cat.label);
    row.total += amount;
    row.count += 1;
    counted += 1;
  }

  return {
    moneyIn: Math.round(moneyIn * 100) / 100,
    moneyOut: Math.round(Math.max(0, moneyOut) * 100) / 100,
    /*
     * `> 0.005` rather than `> 0`: totals are rounded to two decimals, and a residue of a
     * hundredth of a kobo left by floating-point subtraction would otherwise render as a
     * "₦0.00" row with a 0.0% share.
     */
    categories: [...acc.values()]
      .map((row) => ({ ...row, total: Math.round(Math.max(0, row.total) * 100) / 100 }))
      .filter((row) => row.total > 0.005)
      .sort((a, b) => b.total - a.total),
    excluded,
    counted,
  };
}

/**
 * Spending by who it went to, largest first.
 *
 * The counterparty is preferred over the parsed merchant when the caller has resolved
 * one, because it comes from `bank_transfers` or the other wallet's owner — a record,
 * rather than a string parsed out of free text.
 *
 * Rows with no identifiable counterparty are OMITTED rather than bucketed as "Unknown".
 * An "Unknown: ₦180,000.00" line at the top of the list is worse than a shorter list: it
 * looks like an answer and tells the customer nothing.
 */
export function spendByMerchant(txs: readonly CategorisableTransaction[]): SpendRow[] {
  const acc = new Map<string, SpendRow>();
  for (const tx of txs) {
    const cat = categorise(tx);
    if (cat.flow !== "out") continue;
    const amount = Math.abs(Number(tx.amount) || 0);
    if (amount === 0) continue;

    const resolved = sanitiseCounterparty(tx.counterparty);
    const who = resolved || extractMerchant(tx);
    if (!who) continue;

    // Case-folded key so "MTN" and "Mtn" total together; the first spelling seen is the
    // one displayed, since it is what the customer's own records show.
    const key = who.toLowerCase();
    const row = acc.get(key) ?? { key, label: who, total: 0, count: 0 };
    row.total += amount;
    row.count += 1;
    acc.set(key, row);
  }
  return [...acc.values()].sort((a, b) => b.total - a.total);
}
