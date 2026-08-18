/**
 * The payment and transaction state machines.
 *
 * Pure functions over a declared transition table. No database, no provider, no
 * clock — so the rules can be read in one place and exhaustively tested, and so a
 * new rule is a table entry rather than an `if` buried in a service.
 *
 * WHY EVERY TRANSITION CARRIES EVIDENCE
 *
 *   A status change is a claim about somebody's money, and the interesting question
 *   is never "is this transition shaped correctly" but "what makes us believe it".
 *   So a transition is not (from, to). It is (from, to, evidence), and the table
 *   says which evidence is admissible for each edge.
 *
 *   The rule that matters: `succeeded` and `successful` are reachable ONLY from
 *   `provider_verified` or `reconciliation`. Not from a webhook, not from a merchant
 *   call, not from an admin action.
 *
 *   · Not from a webhook, because a webhook body is an unauthenticated claim about
 *     an amount until a server-to-server verify agrees with it. The consumer
 *     platform in this repository credited a balance from a webhook amount when the
 *     verify carried none, which let an attacker-chosen figure win exactly when
 *     verification had nothing to say.
 *
 *   · Not from an admin action, and this is deliberate rather than an oversight. A
 *     support tool that can mark a payment paid is a fraud vector with a friendly
 *     UI: it needs no provider compromise, leaves an audit trail that looks like
 *     ordinary support work, and the money it credits does not exist. Support can
 *     cancel, can fail, can annotate, and cannot manufacture a success.
 *
 * WHY `expired` IS NOT TERMINAL
 *
 *   It reads like a terminal state and it is not, because bank transfers arrive
 *   late. A payer initiates at 14:59, our sweep expires the payment at 15:00, the
 *   transfer settles at 15:04. The money is genuinely in our account.
 *
 *   If `expired` were terminal, that inflow could never be attached to the payment
 *   it belongs to: it would sit in `unattributed_inflows` while the merchant's
 *   customer holds a debit and no receipt. So `expired → succeeded` is permitted on
 *   provider-verified evidence only, which is exactly the evidence that proves the
 *   money arrived.
 *
 * WHY A REPEAT IS A NO-OP AND NOT AN ERROR
 *
 *   Providers redeliver webhooks. A second delivery for a payment already
 *   `succeeded` is ordinary traffic, so `decide()` answers `noop` rather than
 *   `forbidden`. Collapsing the two would force a choice between logging noise on
 *   every redelivery and swallowing genuinely illegal transitions, and the second
 *   is how an illegal transition becomes invisible.
 */

export const PAYMENT_STATUSES = [
  "initialized",
  "pending",
  "processing",
  "succeeded",
  "failed",
  "cancelled",
  "expired",
] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export const TRANSACTION_STATUSES = [
  "created",
  "pending",
  "successful",
  "failed",
  "cancelled",
  "expired",
  "reversed",
] as const;
export type TransactionStatus = (typeof TRANSACTION_STATUSES)[number];

/**
 * What justifies a transition.
 *
 * Ordered loosely by strength. `provider_accepted` is the one most easily
 * misread: it means the provider acknowledged an initiation, which is a statement
 * about a request and not about money.
 */
export const EVIDENCE_KINDS = [
  /** A merchant or their API key asked for this. */
  "merchant_intent",
  /** The provider accepted an initiation. NOT an outcome. */
  "provider_accepted",
  /** A server-to-server verify returned a definite status. The only authority. */
  "provider_verified",
  /** The reconciliation sweep found provider truth we had not seen. */
  "reconciliation",
  /** Our own clock, on an intent nobody acted on. */
  "expiry_sweep",
  /** A human, with a recorded reason. Cannot produce a success. */
  "admin_action",
] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

/** Evidence that money actually arrived, as opposed to evidence about a request. */
export const AUTHORITATIVE_EVIDENCE: readonly EvidenceKind[] = [
  "provider_verified",
  "reconciliation",
];

interface Rule<S extends string> {
  readonly from: S;
  readonly to: S;
  readonly evidence: readonly EvidenceKind[];
  /** Why this edge exists. Read by the invariant tests, not just by people. */
  readonly note: string;
}

// ---------------------------------------------------------------------------
// Payment transitions
// ---------------------------------------------------------------------------

const PAYMENT_RULES: readonly Rule<PaymentStatus>[] = [
  {
    from: "initialized",
    to: "pending",
    evidence: ["merchant_intent", "provider_accepted"],
    note: "Payment instrument issued to the payer — a virtual account, a checkout session.",
  },
  {
    from: "initialized",
    to: "cancelled",
    evidence: ["merchant_intent", "admin_action"],
    note: "Abandoned before anything was presented to a payer.",
  },
  {
    from: "initialized",
    to: "expired",
    evidence: ["expiry_sweep"],
    note: "Nobody acted on the intent.",
  },
  {
    from: "initialized",
    to: "failed",
    evidence: ["provider_verified", "provider_accepted"],
    note: "The provider refused the initiation itself.",
  },
  {
    from: "pending",
    to: "processing",
    evidence: ["provider_accepted", "provider_verified"],
    note: "The payer acted and the provider is working on it.",
  },
  {
    from: "pending",
    to: "succeeded",
    evidence: ["provider_verified", "reconciliation"],
    note: "Verified inflow. A bank transfer commonly skips `processing` entirely.",
  },
  {
    from: "pending",
    to: "failed",
    evidence: ["provider_verified", "reconciliation"],
    note: "The provider reached a decision and it was no.",
  },
  {
    from: "pending",
    to: "cancelled",
    evidence: ["merchant_intent", "admin_action"],
    note: "Withdrawn before the payer completed. Distinct from failed: nobody tried.",
  },
  {
    from: "pending",
    to: "expired",
    evidence: ["expiry_sweep"],
    note: "The window closed. Reversible if a late transfer lands.",
  },
  {
    from: "processing",
    to: "succeeded",
    evidence: ["provider_verified", "reconciliation"],
    note: "The only edge into success from an in-flight payment.",
  },
  {
    from: "processing",
    to: "failed",
    evidence: ["provider_verified", "reconciliation"],
    note: "A verified decline.",
  },
  {
    from: "processing",
    to: "expired",
    evidence: ["expiry_sweep"],
    note: "In flight past the window. Still reversible by a late verify.",
  },
  /*
   * The late-arrival edges.
   *
   * Bank transfers do not respect our expiry window. Without these the money would
   * be in our account with no payment to attach it to, and the payer would hold a
   * debit and no receipt. Authoritative evidence only — an expiry cannot be undone
   * by a merchant asking nicely.
   */
  {
    from: "expired",
    to: "succeeded",
    evidence: ["provider_verified", "reconciliation"],
    note: "A late transfer genuinely arrived. Expiry is our clock, not the payer's.",
  },
  {
    from: "expired",
    to: "failed",
    evidence: ["provider_verified", "reconciliation"],
    note: "A late attempt that the provider declined.",
  },
  /*
   * `failed → succeeded`, which looks alarming and is the safe direction.
   *
   * It means the provider has told us two different things about one payment. The
   * alternative to allowing it is refusing to record money we have been shown
   * evidence of, which does not make the money go away — it makes it untracked.
   * Restricted to `reconciliation` so it cannot happen on the ordinary webhook path,
   * and the engine records the contradiction rather than quietly overwriting.
   */
  {
    from: "failed",
    to: "succeeded",
    evidence: ["reconciliation"],
    note: "Provider contradiction found by the sweep. Recorded loudly, never silently.",
  },
];

// ---------------------------------------------------------------------------
// Transaction transitions
// ---------------------------------------------------------------------------

const TRANSACTION_RULES: readonly Rule<TransactionStatus>[] = [
  {
    from: "created",
    to: "pending",
    evidence: ["provider_accepted", "provider_verified"],
    note: "Awaiting an outcome.",
  },
  {
    from: "created",
    to: "successful",
    evidence: ["provider_verified", "reconciliation"],
    note: "A verified inflow we had no prior record of — the reconciliation entry point.",
  },
  {
    from: "created",
    to: "failed",
    evidence: ["provider_verified", "reconciliation"],
    note: "Declined at the provider.",
  },
  {
    from: "created",
    to: "cancelled",
    evidence: ["merchant_intent", "admin_action"],
    note: "Withdrawn before any provider interaction.",
  },
  {
    from: "created",
    to: "expired",
    evidence: ["expiry_sweep"],
    note: "Never acted on.",
  },
  {
    from: "pending",
    to: "successful",
    evidence: ["provider_verified", "reconciliation"],
    note: "Verified. This is the edge that credits a merchant balance.",
  },
  {
    from: "pending",
    to: "failed",
    evidence: ["provider_verified", "reconciliation"],
    note: "Verified decline.",
  },
  {
    from: "pending",
    to: "expired",
    evidence: ["expiry_sweep"],
    note: "Timed out awaiting an outcome.",
  },
  {
    from: "pending",
    to: "cancelled",
    evidence: ["merchant_intent", "admin_action"],
    note: "Withdrawn while awaiting an outcome.",
  },
  {
    from: "expired",
    to: "successful",
    evidence: ["provider_verified", "reconciliation"],
    note: "Late arrival, mirroring the payment machine.",
  },
  {
    from: "expired",
    to: "failed",
    evidence: ["provider_verified", "reconciliation"],
    note: "Late and declined.",
  },
  {
    from: "failed",
    to: "successful",
    evidence: ["reconciliation"],
    note: "Provider contradiction. Sweep only.",
  },
  /*
   * `successful → reversed` is the only edge out of success, and it must exist.
   *
   * A settled inflow can be reversed by the sending bank or clawed back by the
   * provider. Modelling that as `failed` would be a false statement: the payment did
   * happen and was later undone, and the ledger needs both facts to reconcile. It is
   * a separate state so a reversal cannot be mistaken for a decline in reporting.
   */
  {
    from: "successful",
    to: "reversed",
    evidence: ["provider_verified", "reconciliation"],
    note: "Clawed back after settling. A distinct fact from a decline, not a synonym.",
  },
];

// ---------------------------------------------------------------------------
// Decision
// ---------------------------------------------------------------------------

export type TransitionDecision =
  | { readonly kind: "allowed"; readonly note: string }
  /** Already in the target state. Ordinary traffic: providers redeliver. */
  | { readonly kind: "noop"; readonly reason: string }
  | { readonly kind: "forbidden"; readonly reason: string };

function decide<S extends string>(
  rules: readonly Rule<S>[],
  statuses: readonly S[],
  machine: string,
  from: S,
  to: S,
  evidence: EvidenceKind,
): TransitionDecision {
  if (!statuses.includes(from)) {
    return { kind: "forbidden", reason: `"${from}" is not a ${machine} status.` };
  }
  if (!statuses.includes(to)) {
    return { kind: "forbidden", reason: `"${to}" is not a ${machine} status.` };
  }
  if (from === to) {
    return { kind: "noop", reason: `Already ${to}.` };
  }

  const edge = rules.find((rule) => rule.from === from && rule.to === to);
  if (!edge) {
    return {
      kind: "forbidden",
      reason: `${machine} cannot move from "${from}" to "${to}" by any route.`,
    };
  }
  if (!edge.evidence.includes(evidence)) {
    /*
     * The message names the admissible evidence, because this is the error a
     * developer will hit while writing a new caller and the useful information is
     * what would have been accepted.
     */
    return {
      kind: "forbidden",
      reason:
        `${machine} "${from}" → "${to}" is not justified by ${evidence}. ` +
        `Admissible: ${edge.evidence.join(", ")}.`,
    };
  }
  return { kind: "allowed", note: edge.note };
}

export function decidePaymentTransition(
  from: PaymentStatus,
  to: PaymentStatus,
  evidence: EvidenceKind,
): TransitionDecision {
  return decide(PAYMENT_RULES, PAYMENT_STATUSES, "payment", from, to, evidence);
}

export function decideTransactionTransition(
  from: TransactionStatus,
  to: TransactionStatus,
  evidence: EvidenceKind,
): TransitionDecision {
  return decide(TRANSACTION_RULES, TRANSACTION_STATUSES, "transaction", from, to, evidence);
}

/** The rule tables, for the invariant tests and for generating the SQL guard. */
export const paymentRules = (): readonly Rule<PaymentStatus>[] => PAYMENT_RULES;
export const transactionRules = (): readonly Rule<TransactionStatus>[] => TRANSACTION_RULES;

/**
 * Statuses from which nothing further can happen.
 *
 * Derived from the table rather than listed, so adding an edge cannot leave a
 * hand-maintained list claiming a state is terminal when it is not.
 */
export function terminalPaymentStatuses(): readonly PaymentStatus[] {
  return PAYMENT_STATUSES.filter((status) => !PAYMENT_RULES.some((rule) => rule.from === status));
}

export function terminalTransactionStatuses(): readonly TransactionStatus[] {
  return TRANSACTION_STATUSES.filter(
    (status) => !TRANSACTION_RULES.some((rule) => rule.from === status),
  );
}

export class IllegalTransitionError extends Error {
  override readonly name: string = "IllegalTransitionError";
  constructor(
    readonly detail: {
      readonly machine: "payment" | "transaction";
      readonly from: string;
      readonly to: string;
      readonly evidence: EvidenceKind;
      readonly reason: string;
    },
  ) {
    super(
      `Illegal ${detail.machine} transition ${detail.from} → ${detail.to} ` +
        `(evidence: ${detail.evidence}): ${detail.reason}`,
    );
  }
}
