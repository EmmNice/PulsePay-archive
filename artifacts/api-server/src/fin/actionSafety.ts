// Fin cannot move money. This is the module that makes that structural rather than instructed.
//
// ## Why a prompt is not enough
//
// Fin's system prompt already refuses money movement, and `MONEY_MOVEMENT_REFUSAL` is injected
// when a message looks like a transfer instruction. Both are worth having and neither is a
// control: they constrain what the model SAYS, and a control has to constrain what the system
// CAN DO. A prompt cannot survive a jailbreak, a future prompt edit, a model swap, or a
// well-meaning change that adds one more action kind to a list.
//
// So the rule is enforced here, at the layer that decides what an action is allowed to be:
//
//   1. `SAFE_FIN_ACTIONS` is an exhaustive, frozen allowlist. The executor refuses any kind not
//      in it — default-deny, so a new action is inert until somebody deliberately adds it here.
//   2. Every executor is a CONFIGURATION writer. None of them may touch a wallet balance, write
//      a ledger row, or call a transfer, payout, funding or settlement path.
//   3. `finActionMoneyMovement.test.ts` reads the source of this module, the executor and the
//      proposer and asserts the absence of every money-movement primitive by name. The test is
//      the thing that keeps rule 2 true as the code changes, because a comment cannot.
//
// ## Configuration is not movement
//
// Creating an Auto Fund schedule is allowed and moves nothing: the create path inserts one row
// into `vault_auto_fund_schedules` and stops. The debit happens later, in `vault/autoFund.ts`,
// driven by a cron worker reading `next_run_at` — a different process, on a different trigger,
// through the existing secured settlement path that Fin has no access to and does not call.
//
// That separation is the whole design. Fin can arrange for money to move in future through the
// system's own machinery, under a mandate the customer confirmed. It cannot move any money now,
// and it cannot move money at all.
//
// ## A future-dated subscription is configuration; a subscription starting now is not
//
// `POST /api/subscriptions` can move money, but only on one branch. It computes
// `startsNow = nextPaymentDate <= Date.now()`, and ONLY when that is true does it lock the wallet,
// check the balance and call `billSubscription()` for the first cycle. When the first payment is
// dated in the future, none of that runs: the handler inserts the subscription row and returns.
//
// So a DStv or electricity subscription whose first charge is a future date is a mandate and
// nothing more — the same shape as an Auto Fund schedule, collected later by the biller worker
// through the existing secured path. That is admissible for Fin, and it is what customers actually
// ask for ("take my DStv on the 1st").
//
// The safety of it rests entirely on that date, so the date is not trusted from the proposal:
// `MIN_FUTURE_DEBIT_MS` below is enforced inside the executor against the clock at execution time,
// and a first payment that is not comfortably in the future is REFUSED rather than quietly billed.
// The executor also never imports `billSubscription`, which is asserted by test, so the immediate
// branch is unreachable from Fin even if the date check were somehow wrong.
//
// Airtime and data are excluded by the product itself (`SUBSCRIPTION_CREATABLE_KINDS` is cable and
// electricity only), and the executor reuses that same predicate rather than restating it.
//
// ## Creating a Vault moves nothing either
//
// A vault is created empty. `storage.createVaultSaving` writes `savedAmount: "0.00"` and the product
// keeps funding on an entirely separate route (`POST /api/vault/:id/deposit`, PIN-gated, which Fin
// does not call). So `create_vault` is pure configuration, and it is what stops Fin dead-ending a
// customer who wants to start saving into something new.
//
// An earlier version of this comment claimed the create path was "entangled with an initial-deposit
// option". That was wrong — the two were always separate routes — and the consequence of believing
// it was that Fin told customers to go and open the Vaults section themselves, which is the exact
// failure this whole feature exists to remove.
//
// Creating a vault alone needs no PIN, matching the product's own route. Creating one WITH an Auto
// Fund does, because the schedule is a debit mandate.

/**
 * The complete set of actions Fin may execute. Default-deny: anything absent is refused.
 *
 * Every member must satisfy all three of:
 *   - it writes CONFIGURATION or a planning record, never a balance and never a ledger row;
 *   - it is scoped to the authenticated user's own records;
 *   - it is reversible by the customer through the existing app.
 */
export const SAFE_FIN_ACTIONS = Object.freeze([
  "create_budget",
  "create_goal",
  "remember_income",
  "create_auto_fund",
  "update_auto_fund",
  "create_subscription",
  "create_vault",
] as const);

export type SafeFinAction = (typeof SAFE_FIN_ACTIONS)[number];

/**
 * How far into the future a Fin-created first payment must fall: 6 hours.
 *
 * This is the number that keeps `create_subscription` on the configuration side of the line. The
 * product bills the first cycle immediately when `nextPaymentDate <= now`, so anything at or near
 * the present is a debit. Six hours is not a guess at a sensible user experience — a customer picks
 * a date, not an hour — it is a margin wide enough that clock skew between instances, a queued
 * request, and the biller's own 15-minute sweep cannot conspire to make a "future" date current by
 * the time it is written.
 *
 * Enforced in the executor against the clock at execution time, never against the clock at
 * proposal time: a proposal can sit in the table until it expires, and a date that was safely
 * future when proposed is not necessarily future when confirmed.
 */
export const MIN_FUTURE_DEBIT_MS = 6 * 60 * 60 * 1000;

/**
 * Capabilities Fin must never hold, named so the prohibition is greppable and testable.
 *
 * This list is documentation for a human and an assertion target for the test suite. It is NOT
 * consulted at runtime — a denylist checked at runtime would imply the capability exists and is
 * being filtered, which is precisely the design being avoided. The allowlist above is the runtime
 * control; this is the statement of what may never be added to it.
 */
export const FORBIDDEN_FIN_CAPABILITIES = Object.freeze([
  "transfer money to another account",
  "send money to anyone",
  "withdraw money",
  "fund or debit a wallet",
  "move money into a Vault or Group",
  "move money out of a Vault or Group",
  "break or claim a Vault",
  "initiate or complete a payment",
  "buy airtime, data or any bill",
  "fund or withdraw from a card",
  "approve, release or cancel a payout",
  "post a ledger entry",
  "execute any financial transaction",
] as const);

/**
 * Identifiers that must not appear anywhere in Fin's action path.
 *
 * Asserted by test against the source of the proposer, the executor and this module. Each is a
 * real money-movement primitive in this codebase, so a match means a write path has appeared
 * where there must not be one.
 */
export const MONEY_MOVEMENT_IDENTIFIERS = Object.freeze([
  // Balance mutation
  "wallets.balance",
  "update(wallets)",
  // Ledger writes
  "insert(transactions)",
  "insert(platformRevenue)",
  "postDoubleEntry",
  "recordLedgerEntry",
  // Transfers and payouts
  "insert(bankTransfers)",
  "bankTransfers)",
  "transfers.initiate",
  "insert(vaultPayouts)",
  "vaultPayouts)",
  // Cards
  "cardFunding",
  "fundCard",
  "withdrawFromCard",
  // Vault money movement
  "breakVault",
  "claimVault",
  "insert(vaultSavings)",
  "update(vaultSavings)",
  // The Auto Fund EXECUTION engine — Fin configures schedules, it never runs them.
  "runDueAutoFunding",
  "insert(vaultAutoFundOccurrences)",
  // Bills and VAS
  "purchaseAirtime",
  "purchaseData",
  "payBill",
  // The subscription BILLING engine. Fin may create a future-dated mandate; it may never
  // charge one, and this is the identifier that would mean it could.
  "billSubscription",
] as const);

export function isSafeFinAction(kind: unknown): kind is SafeFinAction {
  return (SAFE_FIN_ACTIONS as readonly string[]).includes(String(kind));
}

/**
 * Thrown when an action kind is not on the allowlist.
 *
 * Its own error type so the route answers 400 rather than 500: a kind that is not allowed is a
 * rejected request, not a server fault, and it must be visible in logs as a refusal.
 */
export class ForbiddenFinActionError extends Error {
  readonly kind: string;

  constructor(kind: string) {
    super(`Fin cannot perform "${kind}".`);
    this.name = "ForbiddenFinActionError";
    this.kind = kind;
  }
}

/**
 * The gate every execution passes through.
 *
 * Called at the top of the executor before any payload is read, so an unknown kind cannot reach
 * validation, a database call, or an audit record that would imply it was attempted.
 */
export function assertSafeFinAction(kind: unknown): SafeFinAction {
  if (!isSafeFinAction(kind)) throw new ForbiddenFinActionError(String(kind));
  return kind;
}
