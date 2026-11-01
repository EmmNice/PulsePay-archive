/**
 * The provider-side work a name change depends on, and whether it is done.
 *
 * The bank's NUBAN name and any card's embossed name must be changed by the partner before staff
 * approve the change in PulsePay. Each partner's confirmation is a stored record (who, when, their
 * reference, a note). A live bank name enquiry can confirm the bank step, but its failure blocks
 * nothing. Steps are named `BANK` and `CARD`, not by vendor, because vendors change.
 */

/** The partner-side work, named by what it is rather than by who does it. */
export type ProviderStepKind = "BANK" | "CARD";

/**
 * Where a step has got to.
 *
 * `REQUIRED` and `SENT` are in flight; the rest are terminal and do not block approval.
 * `REPLACEMENT_REQUIRED` is the normal card outcome: the issuer cannot rename an embossed card,
 * so the customer is told a replacement is needed.
 */
export type ProviderStepState =
  | "REQUIRED"
  | "SENT"
  | "CONFIRMED"
  | "REPLACEMENT_REQUIRED"
  | "NOT_APPLICABLE";

export const PROVIDER_STEP_KINDS: readonly ProviderStepKind[] = Object.freeze(["BANK", "CARD"]);

export const PROVIDER_STEP_STATES: readonly ProviderStepState[] = Object.freeze([
  "REQUIRED",
  "SENT",
  "CONFIRMED",
  "REPLACEMENT_REQUIRED",
  "NOT_APPLICABLE",
]);

/** States that mean "this partner has given us an answer", so approval is not waiting on them. */
export const TERMINAL_STEP_STATES: readonly ProviderStepState[] = Object.freeze([
  "CONFIRMED",
  "REPLACEMENT_REQUIRED",
  "NOT_APPLICABLE",
]);

export function isTerminalStepState(state: ProviderStepState): boolean {
  return TERMINAL_STEP_STATES.includes(state);
}

export interface ProviderStep {
  id?: number;
  requestId: number;
  provider: ProviderStepKind;
  state: ProviderStepState;
  /** When we sent the partner what they need, and who sent it. */
  sentAt?: Date | null;
  sentBy?: string | null;
  /** When the partner's confirmation was recorded, and which member of staff recorded it. */
  confirmedAt?: Date | null;
  confirmedBy?: string | null;
  /** The partner's own reference, such as a ticket number, case id or email subject. */
  reference?: string | null;
  /** Optional stored evidence (their written confirmation), as a storage key. Never a public URL. */
  evidenceKey?: string | null;
  note?: string | null;
}

/** What the admin is told about one step, and what they can do next. */
export interface ProviderStepView {
  provider: ProviderStepKind;
  label: string;
  state: ProviderStepState;
  terminal: boolean;
  /** One line describing where this stands, written for a member of staff. */
  summary: string;
  sentAt?: string | null;
  confirmedAt?: string | null;
  confirmedBy?: string | null;
  reference?: string | null;
  note?: string | null;
}

const LABELS: Record<ProviderStepKind, string> = {
  BANK: "Bank account name",
  CARD: "Card name",
};

export function providerStepLabel(kind: ProviderStepKind): string {
  return LABELS[kind];
}

/**
 * Which steps a request needs. None unless the name changes, and no card step without a card.
 */
export function requiredStepsFor(input: {
  nameIsChanging: boolean;
  hasWallet: boolean;
  hasCard: boolean;
}): ProviderStepKind[] {
  if (!input.nameIsChanging) return [];
  const steps: ProviderStepKind[] = [];
  if (input.hasWallet) steps.push("BANK");
  if (input.hasCard) steps.push("CARD");
  return steps;
}

function describe(step: ProviderStep): string {
  switch (step.state) {
    case "REQUIRED":
      return step.provider === "BANK"
        ? "Not yet sent to the bank. Send the customer's ID and signed authorisation, then record their confirmation here."
        : "Not yet sent to the card issuer.";
    case "SENT":
      return "Sent. Waiting for their written confirmation — record it here when it arrives.";
    case "CONFIRMED":
      return step.provider === "BANK"
        ? "The bank has confirmed the account name is changed."
        : "The card issuer has confirmed the change.";
    case "REPLACEMENT_REQUIRED":
      return "Confirmed that the name cannot be changed on the existing card. A replacement card is needed, and the customer is told so.";
    case "NOT_APPLICABLE":
      return "Nothing to do for this customer.";
  }
}

export function viewOfStep(step: ProviderStep): ProviderStepView {
  return {
    provider: step.provider,
    label: providerStepLabel(step.provider),
    state: step.state,
    terminal: isTerminalStepState(step.state),
    summary: describe(step),
    sentAt: step.sentAt ? new Date(step.sentAt).toISOString() : null,
    confirmedAt: step.confirmedAt ? new Date(step.confirmedAt).toISOString() : null,
    confirmedBy: step.confirmedBy ?? null,
    reference: step.reference ?? null,
    note: step.note ?? null,
  };
}

export interface ApprovalReadiness {
  ready: boolean;
  /** Labels of the steps still waiting on a partner. */
  waitingOn: string[];
  /** True when the bank has confirmed, by a recorded confirmation or a live enquiry. */
  bankConfirmed: boolean;
  /** True when the outcome for the card is that a replacement is needed. */
  cardReplacementRequired: boolean;
  /** One line for the admin explaining why approve is or is not available. */
  reason: string;
}

/**
 * Whether staff may approve: every required step must have an answer.
 * `liveBankConfirmation` can satisfy the bank step on its own, but its absence never blocks.
 */
export function approvalReadiness(input: {
  required: readonly ProviderStepKind[];
  steps: readonly ProviderStep[];
  liveBankConfirmation?: boolean;
}): ApprovalReadiness {
  const byProvider = new Map(input.steps.map((s) => [s.provider, s]));
  const waitingOn: string[] = [];
  let bankConfirmed = false;
  let cardReplacementRequired = false;

  for (const kind of input.required) {
    const step = byProvider.get(kind);
    const state = step?.state ?? "REQUIRED";

    if (kind === "BANK") {
      // A live enquiry showing the new name counts as confirmation; a failed one proves nothing.
      if (state === "CONFIRMED" || input.liveBankConfirmation === true) {
        bankConfirmed = true;
        continue;
      }
      if (state === "NOT_APPLICABLE") continue;
      waitingOn.push(providerStepLabel(kind));
      continue;
    }

    if (state === "REPLACEMENT_REQUIRED") {
      cardReplacementRequired = true;
      continue;
    }
    if (isTerminalStepState(state)) continue;
    waitingOn.push(providerStepLabel(kind));
  }

  const ready = waitingOn.length === 0;
  return {
    ready,
    waitingOn,
    bankConfirmed,
    cardReplacementRequired,
    reason: ready
      ? input.required.length === 0
        ? "No partner confirmation is needed for this change."
        : "Every partner has confirmed their side. Approving will apply the change across PulsePay."
      : `Waiting on ${waitingOn.join(" and ")}. Record the confirmation once you have it — ` +
        `approving before then would leave PulsePay holding a name nothing else agrees with.`,
  };
}
