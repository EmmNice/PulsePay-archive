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
// ## A goal is only ever created ATTACHED to a Vault, and can now be deleted
//
// `create_goal` is gone as a standalone action. Not because goals are worthless — because the only
// kind Fin could create was.
//
// A goal earns its keep in exactly two ways, and both need a Vault:
//
//   - PROGRESS. `goalProgress` reads `saved` from the linked Vault's balance
//     (`vaultBalances.get(goal.vaultId)`). With no link, `saved` is null.
//   - COMPLETION. `alertRules` skips any goal where `saved === null`, so an unlinked goal can never
//     fire the "your goal is fully funded" notification. Not later, not ever.
//
// Fin passed `vaultId: null` every time, so every goal it created was the inert kind: no progress, no
// notification, invisible in the app, and impossible to delete because no screen has ever called
// `DELETE /api/fin/goals/:id`. A customer asked for help saving ₦500,000 four times, tapped the
// button four times, was told "Done" four times, and finished with four records they could neither
// see nor remove.
//
// What a goal adds OVER a Vault is worth keeping though: a Vault has a target but no target DATE, and
// no completion alert. So a goal is now created as part of `create_vault`, linked to the Vault it is
// about, where both of its functions actually work.
//
// `delete_goal` exists because the inert rows are already out there and Fin is the only part of the
// product that knows about them. It removes one planning row belonging to the authenticated user — no
// money, no schedule, no Vault. It is the smallest write in this module and the only way a customer
// currently has to undo something Fin created.
//
// ## Recurring BILLS are not Fin's, even future-dated ones
//
// A future-dated DStv or electricity subscription was briefly on this list. Technically it qualified:
// `POST /api/subscriptions` only bills immediately when `nextPaymentDate <= now`, so a future date
// inserts the mandate and moves nothing, and the executor enforced a margin against that.
//
// It is out by product decision, not by technical necessity. Fin's write surface is deliberately the
// smallest one that answers what customers actually ask it: change how much I save, change when, and
// start a plan. A recurring bill is a standing instruction to pay a third party, its safety depended
// on one date comparison holding under clock skew, and it was the widest of the PIN-gated actions.
// Narrowing to three is worth more than the convenience of the fourth.
//
// Setting up a bill remains available on the Subscriptions screen, with its own full stack of
// guards — `requireKycVerified`, `enforceKycLimits`, `enforceComplianceLimits`,
// `enforceFraudControls`, an idempotency key and the PIN gate — none of which Fin reproduced.
//
// `billSubscription` stays in MONEY_MOVEMENT_IDENTIFIERS below, so if a subscription path is ever
// reintroduced into Fin's action modules the test fails rather than the capability appearing quietly.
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
  "remember_income",
  "create_auto_fund",
  "update_auto_fund",
  "create_vault",
  "delete_goal",
] as const);

/**
 * Fields a Fin edit may touch on an existing Auto Fund schedule.
 *
 * The AMOUNT and the DATE, and nothing else.
 *
 * `vault/autoFundConfig.ts` can change more than this — an end date, an execution hour — because the
 * Vault screen legitimately needs to. Fin does not get that reach. Narrowing here rather than in the
 * service is deliberate: the restriction belongs at Fin's boundary, so the Vault screen keeps its
 * full capability and Fin's smaller surface is enforced independently of it.
 *
 * The practical reason is that an edit is a change to a standing instruction that takes money. The
 * two things a customer actually asks Fin to change are how much and when; every additional field is
 * one more thing that could be altered by a confirmation the customer skim-read.
 */
export const FIN_EDITABLE_AUTOFUND_FIELDS = Object.freeze([
  "amount",
  "frequency",
  "executionDay",
] as const);

export type FinEditableAutoFundField = (typeof FIN_EDITABLE_AUTOFUND_FIELDS)[number];

export function isFinEditableAutoFundField(field: string): field is FinEditableAutoFundField {
  return (FIN_EDITABLE_AUTOFUND_FIELDS as readonly string[]).includes(field);
}

export type SafeFinAction = (typeof SAFE_FIN_ACTIONS)[number];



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
