/**
 * The provider-side work a name change depends on, and whether it is actually done.
 *
 * ## The model
 *
 * A customer's name lives in three places that PulsePay does not own: the name the BANK holds on the
 * NUBAN (which every other bank returns on a name enquiry), and the name embossed on any CARD. Both
 * have to be dealt with by the partner before PulsePay's own records may change, or PulsePay ends up
 * asserting a name nothing else agrees with.
 *
 * The order is:
 *
 *   1. the customer submits the request and we collect the documents;
 *   2. we send what each partner needs;
 *   3. we wait for each partner to confirm they have done their part;
 *   4. and ONLY THEN does a member of staff approve in PulsePay, which applies everything internally.
 *
 * ## Why the confirmation is recorded rather than looked up
 *
 * The previous design asked the bank, live, at the instant the admin pressed approve, and blocked if
 * that one call did not come back with the new name. That made an unrelated outage — or a bank that
 * confirms by email rather than over an API — into a reason the customer's request could not be
 * completed. It also meant the only way through was a free-text "override" note, so the difference
 * between "the bank has confirmed and our API call just failed" and "nobody has confirmed anything"
 * came down to how carefully somebody typed.
 *
 * A confirmation is now a record: who took it, when, the partner's own reference, and an optional note.
 * Approval reads that record. The live enquiry still runs, but as CORROBORATION — when it agrees it is
 * recorded automatically, and when it cannot be reached it no longer decides anything.
 *
 * ## The customer never sees any of this
 *
 * `provider` is `BANK` and `CARD`, not the partners' names. Which institution issues the NUBAN or the
 * plastic is PulsePay's business, it changes over time, and an audit trail that hard-codes a vendor
 * name reads as a lie the day the vendor changes. The customer is told their request was processed.
 */

/** The partner-side work, named by what it is rather than by who does it. */
export type ProviderStepKind = "BANK" | "CARD";

/**
 * Where a step has got to.
 *
 * `REQUIRED` and `SENT` are in-flight. The other three are terminal — an answer exists, so approval is
 * no longer waiting on this partner:
 *
 *  - `CONFIRMED` — the partner has done it.
 *  - `REPLACEMENT_REQUIRED` — the partner cannot change it in place, and a new item is needed. This is
 *    the honest outcome for a card: the name is embossed when the card is made and the issuer has no
 *    rename operation, so the existing card keeps its name until it is replaced. It is a RESULT, not a
 *    failure — the customer is told plainly, which is why it does not block approval.
 *  - `NOT_APPLICABLE` — there is nothing to do, e.g. the customer holds no card.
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
  /** The partner's own reference — a ticket number, a case id, an email subject. */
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
 * Which steps a given request actually needs.
 *
 * A date-of-birth correction needs neither — no partner holds a name that changes. A customer with no
 * card needs no card step. Asking for a confirmation that cannot exist is how a queue becomes noise
 * that staff learn to click past.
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
  /** The steps still waiting on a partner, by label — what the admin has to chase. */
  waitingOn: string[];
  /** True when the bank has confirmed, by a recorded confirmation or a live enquiry. */
  bankConfirmed: boolean;
  /** True when the outcome for the card is that a replacement is needed. */
  cardReplacementRequired: boolean;
  /** One line for the admin explaining why approve is or is not available. */
  reason: string;
}

/**
 * May staff approve yet?
 *
 * Only when every step the request needs has an answer. `liveBankConfirmation` is the corroborating
 * enquiry: it can SATISFY the bank step on its own (the bank plainly holds the new name, so there is
 * nothing to wait for), but its absence proves nothing and must not block — which is the whole point of
 * recording confirmations.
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
      // A live enquiry that agrees is as good as a recorded confirmation — the bank demonstrably holds
      // the new name. The reverse is not true.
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
