// Fin cannot move money, and this module enforces that in code rather than in the prompt.
// The executor refuses any kind not in `SAFE_FIN_ACTIONS`, and every allowed action writes only
// configuration or planning records. `finActionMoneyMovement.test.ts` scans this module, the
// executor and the proposer for the identifiers listed below.
// Nothing Fin does needs a credential: Auto Fund schedules, recurring bills and vault deposits
// stay on their PIN-gated screens, which Fin links to via `fin/destinations.ts`.

/**
 * The complete set of actions Fin may execute; anything absent is refused.
 *
 * Each must write only configuration or planning records for the authenticated user, be reversible
 * in the app, and need no PIN, biometric or step-up.
 */
export const SAFE_FIN_ACTIONS = Object.freeze([
  "create_budget",
  "remember_income",
  "create_vault",
  "delete_goal",
  /** Money Manager: start tracking a bill with reminders. Writes mm_bills only; paying stays with the customer. */
  "track_bill",
  /** Self-reported debt owed elsewhere, for payoff plans. Writes fin_debts only; pays nothing. */
  "record_debt",
] as const);

export type SafeFinAction = (typeof SAFE_FIN_ACTIONS)[number];



/**
 * Capabilities Fin must never hold, listed for tests and readers.
 *
 * Not consulted at runtime; the allowlist above is the runtime control.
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
 * Money-movement identifiers that must not appear in Fin's action path.
 *
 * Tests check the proposer, the executor and this module for each one.
 */
export const MONEY_MOVEMENT_IDENTIFIERS = Object.freeze([
  "wallets.balance",
  "update(wallets)",
  "insert(transactions)",
  "insert(platformRevenue)",
  "postDoubleEntry",
  "recordLedgerEntry",
  "insert(bankTransfers)",
  "bankTransfers)",
  "transfers.initiate",
  "insert(vaultPayouts)",
  "vaultPayouts)",
  "cardFunding",
  "fundCard",
  "withdrawFromCard",
  "breakVault",
  "claimVault",
  "insert(vaultSavings)",
  "update(vaultSavings)",
  // Auto Fund execution engine.
  "runDueAutoFunding",
  "insert(vaultAutoFundOccurrences)",
  "purchaseAirtime",
  "purchaseData",
  "payBill",
  // Subscription billing engine.
  "billSubscription",
] as const);

/**
 * PIN-gated configuration Fin must not write, even though it moves no money.
 *
 * Tests check the proposer and the executor, so an existing executor cannot call these services.
 */
export const PIN_GATED_CAPABILITIES_FIN_MUST_NOT_HOLD = Object.freeze([
  "createAutoFundSchedule",
  "updateAutoFundSchedule",
  "cancelAutoFundSchedule",
  "insert(vaultAutoFundSchedules)",
  "update(vaultAutoFundSchedules)",
] as const);

export function isSafeFinAction(kind: unknown): kind is SafeFinAction {
  return (SAFE_FIN_ACTIONS as readonly string[]).includes(String(kind));
}

/**
 * Thrown when an action kind is not on the allowlist.
 *
 * A separate type so the route answers 400, not 500, and logs it as a refusal.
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
 * Called before any payload is read, so an unknown kind never reaches validation, the database or the audit log.
 */
export function assertSafeFinAction(kind: unknown): SafeFinAction {
  if (!isSafeFinAction(kind)) throw new ForbiddenFinActionError(String(kind));
  return kind;
}
