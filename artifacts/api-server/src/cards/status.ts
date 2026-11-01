export type SettledCardStatus = "active" | "frozen" | "terminated";

export type PendingCardStatus = "freeze_pending" | "unfreeze_pending" | "termination_pending";

export type ProvisioningCardStatus = "pending";

export const PROVISIONING_STATUS: ProvisioningCardStatus = "pending";

export type CardStatus = SettledCardStatus | PendingCardStatus | ProvisioningCardStatus;

export type CardSyncStatus =
  | "CONFIRMED"
  | "PENDING"
  | "FAILED"
  | "UNKNOWN";

export type FreezeReason =
  | "CUSTOMER"
  | "ADMIN_RISK"
  | "FRAUD_ENGINE"
  | "NSF"
  | "PIN_LOCKOUT"
  | "PND"
  | "REPEATED_FAILED_TRANSACTIONS"
  | "DEVICE_COMPROMISE"
  | "ISSUER"
  /** Frozen by a Duress PIN (security/). Shown to the customer as active: duress is silent. */
  | "SECURITY_DURESS"
  /** Frozen by the customer's Emergency Lock. Lifted only by account recovery. */
  | "SECURITY_LOCK";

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
  "freeze",
]);

const TERMINATED = new Set([
  "terminated", "cancelled", "canceled", "closed", "deleted", "destroyed",
  "expired", "revoked", "voided",
  "terminate",
]);

export type ProviderIssuanceStage = "provisioning" | "issued" | "failed";

export function classifyProviderIssuanceStatus(raw: unknown): ProviderIssuanceStage | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  if (s === "pending" || s === "approved" || s === "processing") return "provisioning";
  if (s === "failed" || s === "declined" || s === "rejected") return "failed";
  if (ACTIVE.has(s) || FROZEN.has(s) || TERMINATED.has(s)) return "issued";
  return null;
}

export function normalizeProviderCardStatus(raw: unknown): SettledCardStatus | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
  if (ACTIVE.has(s)) return "active";
  if (FROZEN.has(s)) return "frozen";
  if (TERMINATED.has(s)) return "terminated";
  return null;
}

export function isPendingStatus(status: string): status is PendingCardStatus {
  return (PENDING_STATUSES as readonly string[]).includes(status);
}

export function isProvisioningStatus(status: string): status is ProvisioningCardStatus {
  return status === PROVISIONING_STATUS;
}

export function isSettledStatus(status: string): status is SettledCardStatus {
  return (SETTLED_STATUSES as readonly string[]).includes(status);
}

export function canTransition(current: string, next: CardStatus): boolean {
  if (current === "terminated") return next === "terminated";
  if (current === "termination_pending") {
    return next === "terminated" || next === "termination_pending";
  }
  return true;
}

export function isUsable(status: string): boolean {
  return status === "active";
}

export function targetOf(status: PendingCardStatus): SettledCardStatus {
  switch (status) {
    case "freeze_pending": return "frozen";
    case "unfreeze_pending": return "active";
    case "termination_pending": return "terminated";
  }
}

const CUSTOMER_LIFTABLE: readonly FreezeReason[] = ["CUSTOMER"];

export function customerMayUnfreeze(reason: string | null | undefined): boolean {
  if (!reason) return true;
  return (CUSTOMER_LIFTABLE as readonly string[]).includes(reason);
}

export function unfreezeBlockedMessage(reason: string | null | undefined): string {
  switch (reason) {
    case "FRAUD_ENGINE":
    case "ADMIN_RISK":
      return "This card is frozen while our risk team reviews recent activity. Please contact support@pulsepay.com.ng and we'll help you straight away.";
    case "DEVICE_COMPROMISE":
      return "This card was frozen because a lost or compromised device was reported. For your protection we need to verify your identity before unfreezing it — please contact support@pulsepay.com.ng.";
    case "PND":
      return "Card payments are paused on this account while we complete a review. Please contact support@pulsepay.com.ng — they can tell you what is needed.";
    case "PIN_LOCKOUT":
      return "This card is frozen after several incorrect PIN attempts. Reset your card PIN to unfreeze it, or contact support@pulsepay.com.ng.";
    case "NSF":
      return "This card is frozen because a maintenance fee is unpaid. Top up your wallet and the card will be reinstated automatically.";
    case "REPEATED_FAILED_TRANSACTIONS":
      return "This card is frozen after several declined payments left fees unpaid. Top up your wallet and the card will be reinstated automatically.";
    case "ISSUER":
      return "There is a block on this card. Please contact support@pulsepay.com.ng and we'll look into it.";
    case "SECURITY_LOCK":
      return "This card is frozen because your account is in emergency lock. It is unfrozen automatically when you complete account recovery in Settings → Security.";
    default:
      return "This card cannot be unfrozen from the app. Please contact support@pulsepay.com.ng.";
  }
}

export function customerLabel(status: string): string {
  switch (status) {
    case "active": return "Active";
    case "frozen": return "Frozen";
    case "terminated": return "Terminated";
    case "freeze_pending": return "Freezing…";
    case "unfreeze_pending": return "Unfreezing…";
    case "termination_pending": return "Terminating…";
    case "pending": return "Activating…";
    default: return "Unknown";
  }
}

export function customerStatusMessage(status: string): string {
  switch (status) {
    case "active": return "Your card is active.";
    case "frozen": return "Your card is frozen. No payments can be made with it.";
    case "terminated": return "This card has been permanently terminated.";
    case "freeze_pending":
      return "We're freezing your card. It cannot be used for payments in the meantime.";
    case "unfreeze_pending":
      return "We're unfreezing your card. It stays protected until that's complete.";
    case "termination_pending":
      return "We're terminating this card. It cannot be used for payments.";
    case "pending":
      return "Your card is being activated by the issuer. It usually takes a moment, and you'll be able to use it as soon as they confirm.";
    default: return "We're checking this card's status.";
  }
}

export type CardState =
  | "ACTIVE"
  | "FROZEN_BY_CUSTOMER"
  | "MAINTENANCE_DUE"
  | "FROZEN_BY_PULSEPAY"
  | "TERMINATED";

export function cardStateOf(card: {
  status: string | null | undefined;
  freezeReason?: string | null;
  nsfDay?: number | null;
}): CardState {
  const status = card.status ?? "active";

  if (status === "terminated" || status === "termination_pending") return "TERMINATED";

  const frozen = status === "frozen" || status === "freeze_pending" || status === "unfreeze_pending";
  if (frozen) {
    return customerMayUnfreeze(card.freezeReason) ? "FROZEN_BY_CUSTOMER" : "FROZEN_BY_PULSEPAY";
  }

  if ((card.nsfDay ?? 0) > 0) return "MAINTENANCE_DUE";
  return "ACTIVE";
}

export function stateIsCustomerLiftable(card: {
  status: string | null | undefined;
  freezeReason?: string | null;
  nsfDay?: number | null;
}): boolean {
  return cardStateOf(card) === "FROZEN_BY_CUSTOMER";
}

export function cardStateLabel(state: CardState, status?: string | null): string {
  if (status === "freeze_pending") return "Freezing…";
  if (status === "unfreeze_pending") return "Unfreezing…";
  if (status === "termination_pending") return "Terminating…";

  switch (state) {
    case "ACTIVE": return "Active";
    case "FROZEN_BY_CUSTOMER": return "Frozen";
    case "MAINTENANCE_DUE": return "Fee due";
    case "FROZEN_BY_PULSEPAY": return "Frozen";
    case "TERMINATED": return "Terminated";
  }
}
