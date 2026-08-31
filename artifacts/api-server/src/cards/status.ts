/**
 * Card status normalisation and the provider-synchronisation state model.
 *
 * ## Two different questions
 *
 * A card has a *settled* state (active / frozen / terminated) and a *transition*
 * state (we have asked Allawee to change it and do not yet know the outcome).
 * Collapsing those into one field is what allowed PulsePay to record a card as
 * FROZEN while the card was still unblocked at the issuer — a card the customer
 * had been told was safe, still spendable by whoever had it.
 *
 * So there are three settled states, three pending states, and a separate
 * `CardSyncStatus` describing our confidence in the provider agreeing.
 *
 * ## The rule that matters
 *
 * `isUsable` returns true for `active` ONLY. Every pending state is unusable,
 * including `unfreeze_pending`: if we asked Allawee to unblock a card and do not
 * yet know whether it worked, the safe answer is to keep treating it as
 * protected. Failing safe here costs a customer a retry; failing open costs them
 * their money.
 *
 * ## Provider vocabulary
 *
 * The provider is not obliged to use our words, and the adapter previously did a
 * bare `raw.status as VirtualCardStatus` cast — so any string the issuer sent
 * (ACTIVE, BLOCKED, INACTIVE, SUSPENDED, canceled…) flowed unchecked into a
 * column with no enum or CHECK behind it. Mapping is explicit and returns null
 * for anything unrecognised, so callers log and ignore rather than corrupt state.
 */

/** A state the card has actually settled into. */
export type SettledCardStatus = "active" | "frozen" | "terminated";

/** A state meaning "asked the provider, outcome not yet confirmed". */
export type PendingCardStatus = "freeze_pending" | "unfreeze_pending" | "termination_pending";

/**
 * "The issuer is still bringing this card into existence."
 *
 * Distinct from the `*_pending` states above, which are about a change WE
 * requested to an existing card. This one is about the card not being finished
 * yet, and it exists because card issuance is asynchronous at some providers:
 * Swerv's `POST /cards` returns only a card id, and its `card.created` webhook is
 * what confirms issuance completed.
 *
 * It is spelled `pending` because that is the value `VirtualCardStatus` (the DTO
 * type) already used and what both clients already render as "Activating…".
 * Naming it here matters for two concrete reasons:
 *
 *   - `isUsable` must refuse it. It does, being an allowlist of `active` alone.
 *   - the reconciler must treat `pending → active` as a normal ACTIVATION, not as
 *     the issuer disagreeing with us. Without this type, that settle fell through
 *     to the divergence branch and logged a high-severity `card_state_diverged`
 *     event for every single card issued — burying real divergence in routine
 *     traffic, which is how an alert channel stops being read.
 */
export type ProvisioningCardStatus = "pending";

export const PROVISIONING_STATUS: ProvisioningCardStatus = "pending";

export type CardStatus = SettledCardStatus | PendingCardStatus | ProvisioningCardStatus;

/** Confidence that PulsePay's status matches Allawee's. */
export type CardSyncStatus =
  /** Provider confirmed this exact state. */
  | "CONFIRMED"
  /** Request in flight, or awaiting retry. */
  | "PENDING"
  /** Provider refused or was unreachable. Needs attention. */
  | "FAILED"
  /** We cannot tell what the provider did — e.g. a timeout after sending. */
  | "UNKNOWN";

/** Why a card is not active. Drives whether the customer may self-unfreeze. */
export type FreezeReason =
  /** The customer froze it themselves. */
  | "CUSTOMER"
  /** An admin or risk officer froze it. */
  | "ADMIN_RISK"
  /** The fraud engine froze it automatically. */
  | "FRAUD_ENGINE"
  /** Unpaid maintenance fee. */
  | "NSF"
  /** Too many wrong card-PIN attempts. */
  | "PIN_LOCKOUT"
  /**
   * Too many eligible, provider-confirmed-billable failed authorisations in the window.
   *
   * A distinct reason rather than reusing `ADMIN_RISK` or `NSF`, because the exit is
   * different: this one clears when the outstanding card fees are settled, which is what
   * `cards/feeRecovery.ts` acts on. `NSF` is arrears on the maintenance fee specifically,
   * and conflating them would let one be cleared by settling the other.
   *
   * Not customer-liftable — `CUSTOMER_LIFTABLE` below is an allowlist of one, so this is
   * non-liftable automatically.
   */
  | "REPEATED_FAILED_TRANSACTIONS"
  /** Customer reported a lost or compromised device. */
  | "DEVICE_COMPROMISE"
  /** The issuer changed it on their side; we are following. */
  | "ISSUER";

export const SETTLED_STATUSES: readonly SettledCardStatus[] = ["active", "frozen", "terminated"];
export const PENDING_STATUSES: readonly PendingCardStatus[] = [
  "freeze_pending",
  "unfreeze_pending",
  "termination_pending",
];

const ACTIVE = new Set([
  "active", "activated", "live", "enabled", "unblocked", "ok", "normal",
]);

const FROZEN = new Set([
  "frozen", "blocked", "block", "suspended", "locked", "paused", "inactive", "disabled",
]);

const TERMINATED = new Set([
  "terminated", "cancelled", "canceled", "closed", "deleted", "destroyed",
  "expired", "revoked", "voided",
]);

/**
 * Map a provider status string onto our settled vocabulary.
 * Returns null when the value is unknown — never guess.
 *
 * Only ever returns a SETTLED status: a pending state is a fact about our own
 * request, never something the provider reports.
 */
export function normalizeProviderCardStatus(raw: unknown): SettledCardStatus | null {
  if (typeof raw !== "string") return null;
  // Strip every separator rather than converting them, so "un-blocked",
  // "un blocked" and "unblocked" all match. An earlier version mapped
  // separators to "_", which left hyphenated provider vocabulary unrecognised.
  const s = raw.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  if (ACTIVE.has(s)) return "active";
  if (FROZEN.has(s)) return "frozen";
  if (TERMINATED.has(s)) return "terminated";
  return null;
}

export function isPendingStatus(status: string): status is PendingCardStatus {
  return (PENDING_STATUSES as readonly string[]).includes(status);
}

/**
 * True when the card has not finished being issued.
 *
 * Deliberately NOT folded into `isPendingStatus`: that predicate drives the
 * reconciler's "we asked for a change and are awaiting the outcome" retry path,
 * which would re-issue a freeze/unfreeze/terminate operation. A provisioning card
 * has no such operation to retry — it is simply not ready yet.
 */
export function isProvisioningStatus(status: string): status is ProvisioningCardStatus {
  return status === PROVISIONING_STATUS;
}

export function isSettledStatus(status: string): status is SettledCardStatus {
  return (SETTLED_STATUSES as readonly string[]).includes(status);
}

/**
 * Whether a local status may transition to `next`.
 *
 * Termination is final: the issuer has DELETEd the card, so nothing may move a
 * terminated card back to active or frozen. This is the invariant that stops a
 * dead card being presented to a customer as usable.
 *
 * `termination_pending` is also protected: once termination has been requested,
 * the only permitted outcomes are `terminated` (it worked) or staying pending
 * (retry). Allowing it back to active would hand the customer a card we are in
 * the middle of destroying.
 */
export function canTransition(current: string, next: CardStatus): boolean {
  if (current === "terminated") return next === "terminated";
  if (current === "termination_pending") {
    return next === "terminated" || next === "termination_pending";
  }
  return true;
}

/**
 * Card states in which the card can still be used for payments.
 *
 * Deliberately an allowlist of one. Any pending state means we do not know what
 * the issuer thinks, and the only safe reading of "I'm not sure whether this card
 * is blocked" is to refuse to spend from it.
 */
export function isUsable(status: string): boolean {
  return status === "active";
}

/**
 * The settled state a pending state is trying to reach. Used by the reconciler to
 * decide whether the provider's reported state means success.
 */
export function targetOf(status: PendingCardStatus): SettledCardStatus {
  switch (status) {
    case "freeze_pending": return "frozen";
    case "unfreeze_pending": return "active";
    case "termination_pending": return "terminated";
  }
}

/**
 * Freeze reasons the customer is allowed to lift themselves.
 *
 * A customer who froze their own card because they misplaced their phone must be
 * able to unfreeze it without contacting anyone — making that hard just teaches
 * people not to use the freeze button.
 *
 * Everything else requires review. A card frozen for suspected fraud, account
 * takeover, a device compromise, PIN brute-forcing, or by an admin is frozen
 * BECAUSE we are not currently confident the person holding the credentials is
 * the customer — so accepting that same session's request to unfreeze it would
 * make the control decorative. NSF is excluded too: the block is unpaid arrears,
 * and settling them restores the card automatically.
 */
const CUSTOMER_LIFTABLE: readonly FreezeReason[] = ["CUSTOMER"];

export function customerMayUnfreeze(reason: string | null | undefined): boolean {
  if (!reason) return true; // legacy rows with no recorded reason
  return (CUSTOMER_LIFTABLE as readonly string[]).includes(reason);
}

/** Human-readable explanation for a customer who cannot self-unfreeze. */
export function unfreezeBlockedMessage(reason: string | null | undefined): string {
  switch (reason) {
    case "FRAUD_ENGINE":
    case "ADMIN_RISK":
      return "This card is frozen while our risk team reviews recent activity. Please contact support@pulsepay.com.ng and we'll help you straight away.";
    case "DEVICE_COMPROMISE":
      return "This card was frozen because a lost or compromised device was reported. For your protection we need to verify your identity before unfreezing it — please contact support@pulsepay.com.ng.";
    case "PIN_LOCKOUT":
      return "This card is frozen after several incorrect PIN attempts. Reset your card PIN to unfreeze it, or contact support@pulsepay.com.ng.";
    case "NSF":
      return "This card is frozen because a maintenance fee is unpaid. Top up your wallet and the card will be reinstated automatically.";
    case "ISSUER":
      return "The card issuer has placed a block on this card. Please contact support@pulsepay.com.ng so we can look into it with them.";
    default:
      return "This card cannot be unfrozen from the app. Please contact support@pulsepay.com.ng.";
  }
}

/** Customer-facing label for any state, including the pending ones. */
export function customerLabel(status: string): string {
  switch (status) {
    case "active": return "Active";
    case "frozen": return "Frozen";
    case "terminated": return "Terminated";
    case "freeze_pending": return "Freezing…";
    case "unfreeze_pending": return "Unfreezing…";
    case "termination_pending": return "Terminating…";
    // The issuer has not finished creating the card. Both clients already render
    // this state as "Activating…"; saying "Unknown" here contradicted them.
    case "pending": return "Activating…";
    default: return "Unknown";
  }
}

/**
 * Customer-facing explanation. Never says a card is safe when we are not sure.
 */
export function customerStatusMessage(status: string): string {
  switch (status) {
    case "active": return "Your card is active.";
    case "frozen": return "Your card is frozen. No payments can be made with it.";
    case "terminated": return "This card has been permanently terminated.";
    case "freeze_pending":
      return "We're freezing your card with the issuer. It cannot be used for payments in the meantime.";
    case "unfreeze_pending":
      return "We're unfreezing your card with the issuer. It stays protected until they confirm.";
    case "termination_pending":
      return "We're terminating this card with the issuer. It cannot be used for payments.";
    case "pending":
      return "Your card is being activated by the issuer. It usually takes a moment, and you'll be able to use it as soon as they confirm.";
    default: return "We're checking this card's status.";
  }
}
