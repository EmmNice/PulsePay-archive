/**
 * CARD_BALANCE_DRIFT — does the issuer agree with us about what a card holds?
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why this exists
 *
 * On 2026-09-09 a customer's naira card displayed ₦3,000 while its issuer held ₦1, and
 * nothing in PulsePay noticed. The card had been funded three times; the issuer had never
 * been told; and the disagreement was only discovered when a freeze caused the issuer to
 * push its own figure and overwrite ours. Two days of drift, found by the customer.
 *
 * A detector would have caught it minutes after the first funding. That is the entire
 * justification for this module: not to fix a balance, but to make a disagreement
 * impossible to keep.
 *
 * See docs/incident-2026-09-09-ngn-card-unbacked-balance.md.
 *
 * ## Detection only — it moves no money and writes no balance
 *
 * This is deliberate, and it follows `bills/reconciliationExceptions.ts`, which makes the
 * same argument for the same reason: the defect that area is recovering from was an
 * automated process deciding, on no evidence, what had happened and moving money on it. A
 * detector that could also act would be that mistake with more steps.
 *
 * So: it reads, it compares, it records, it alarms. It never writes `virtual_cards.balance`,
 * never credits or debits a wallet, and never resolves its own findings. Remediation is a
 * human decision, taken with the values in front of them.
 *
 * ## Three balances, and why each is needed
 *
 * | Source | What it is |
 * |---|---|
 * | Issuer | The authority. What the card can actually spend. |
 * | `virtual_cards.balance` | Our reconciliation copy — and, today, what `cards/withdrawal.ts` validates a withdrawal against. |
 * | `card_transactions` derived | What our own movement history implies. |
 *
 * Comparing only the first two would have caught the incident. Comparing the third as well
 * is what caught the ₦1 double count inside it: the stored figure was ₦3,000 while our own
 * ledger implied ₦2,999, because the creation minimum had been counted twice — once by
 * `createVirtualCard` and again by the FUNDING webhook. Two of our own records disagreeing
 * is a different fault from disagreeing with the issuer, and it needs naming separately.
 *
 * ## What the derived balance deliberately excludes, and why that is not a shortcut
 *
 * `CREDIT` minus `DEBIT`. `FEE` and `REVERSAL` rows are excluded:
 *
 *   - `FEE` is ambiguous in this schema. Some fees are charged to the card's own balance
 *     (`"Monthly card maintenance fee ($2) — paid from the card's own balance"`) and some to
 *     the wallet (the ₦2,500 NGN issuance fee, which has a matching `card_issuance_fee`
 *     wallet debit). The rows are not distinguishable by type alone. Including them made the
 *     derived figure ₦499 for a card whose real movement history is ₦2,999 — so including
 *     them would manufacture drift on every card that has ever paid a fee.
 *   - `REVERSAL` rows record money returned to the WALLET, not to the card (see
 *     `cards/reversal.ts`), so they do not move a card balance either.
 *
 * The fee total is reported alongside as context rather than folded in, and the ambiguity is
 * stated in the record instead of being quietly resolved one way. Fixing it means marking
 * which side funded each fee, which is a schema change and a separate piece of work.
 */

/** The three figures plus the in-flight amount, as gathered for one card. */
export interface CardBalanceSnapshot {
  /** The issuer's figure. `null` when the provider could not be read — NOT zero. */
  providerBalance: number | null;
  /** `virtual_cards.balance`. */
  storedBalance: number;
  /** `SUM(CREDIT) − SUM(DEBIT)` over settled card ledger rows. */
  ledgerBalance: number;
  /**
   * Card-currency total of withdrawals we have authorised and the issuer has not yet
   * settled. PulsePay debits the stored balance at authorisation, so during that window the
   * issuer legitimately reports MORE than we do, by exactly this amount.
   */
  pendingWithdrawalAmount: number;
  /** Fee rows, reported as context. See the note above on why they are not folded in. */
  feeTotal: number;
  currency: string;
}

export type DriftKind =
  /**
   * We believe the card holds more than the issuer does.
   *
   * The dangerous direction, and the one the incident was. `cards/withdrawal.ts` validates a
   * withdrawal against the stored figure, so this is spendable value that does not exist —
   * PulsePay would pay out naira against it.
   */
  | "STORED_ABOVE_PROVIDER"
  /**
   * The issuer holds more than we believe.
   *
   * Not a loss to PulsePay, and still a defect: the customer is under-served, and a
   * withdrawal will be refused for a balance they actually have.
   */
  | "STORED_BELOW_PROVIDER"
  /** Our own two records disagree, regardless of what the issuer says. */
  | "LEDGER_DISAGREES_WITH_STORED";

export type DriftVerdict =
  | {
      drifted: false;
      /**
       * `AGREES` — all three match.
       * `PROVIDER_UNREADABLE` — no verdict is possible; explicitly not "agrees".
       * `IN_FLIGHT_EXPLAINS_IT` — the gap is exactly an authorised, unsettled withdrawal.
       */
      reason: "AGREES" | "PROVIDER_UNREADABLE" | "IN_FLIGHT_EXPLAINS_IT";
    }
  | {
      drifted: true;
      /** Every disagreement found, so a record carries the whole picture. */
      kinds: DriftKind[];
      severity: "critical" | "high";
      /** Signed, in major units: positive means the first named side is higher. */
      storedMinusProvider: number;
      storedMinusLedger: number;
      ledgerMinusProvider: number;
      detail: string;
    };

/**
 * Compare in MINOR units.
 *
 * Card balances arrive from the issuer as JSON numbers and land in `numeric` columns, and
 * the issuer really does send values like `3.9299999999999997` — that exact figure is in the
 * webhook inbox. A float comparison would report binary dust as a financial discrepancy and
 * bury every real finding in noise.
 *
 * Rounding to the minor unit is not a tolerance: after rounding, the comparison is exact.
 * There is deliberately no "close enough" band, because a band is where a real one-kobo
 * leak hides.
 */
function minor(amount: number): number {
  return Math.round(amount * 100);
}

/** Major-unit difference from two minor-unit figures, without reintroducing float dust. */
function diff(aMinor: number, bMinor: number): number {
  return (aMinor - bMinor) / 100;
}

export function classifyCardBalanceDrift(snapshot: CardBalanceSnapshot): DriftVerdict {
  const stored = minor(snapshot.storedBalance);
  const ledger = minor(snapshot.ledgerBalance);
  const pending = minor(snapshot.pendingWithdrawalAmount);

  /*
   * A provider we could not read is NOT agreement.
   *
   * Returning `AGREES` on a failed read would make an outage look like a clean sweep, which
   * is the failure mode `readiness` had: a deployment on sandbox reporting itself configured
   * because an unset variable read as fine. The sweep records the attempt and moves on.
   */
  if (snapshot.providerBalance === null) {
    return { drifted: false, reason: "PROVIDER_UNREADABLE" };
  }
  const provider = minor(snapshot.providerBalance);

  const storedVsProvider = stored - provider;
  const storedVsLedger = stored - ledger;

  /*
   * The one legitimate gap. PulsePay debits the stored balance when it authorises a
   * withdrawal; the issuer debits when it settles. In between, the issuer reports more than
   * we do by exactly the authorised amount, and that is correct on both sides.
   *
   * Required to be EXACT, and required to be in the right direction. "Within the pending
   * amount" would swallow a real shortfall that happened to be smaller than an in-flight
   * withdrawal.
   */
  if (storedVsProvider === -pending && pending > 0 && storedVsLedger === 0) {
    return { drifted: false, reason: "IN_FLIGHT_EXPLAINS_IT" };
  }

  if (storedVsProvider === 0 && storedVsLedger === 0) {
    return { drifted: false, reason: "AGREES" };
  }

  const kinds: DriftKind[] = [];
  if (storedVsProvider > 0) kinds.push("STORED_ABOVE_PROVIDER");
  if (storedVsProvider < 0) kinds.push("STORED_BELOW_PROVIDER");
  if (storedVsLedger !== 0) kinds.push("LEDGER_DISAGREES_WITH_STORED");

  const parts: string[] = [];
  if (storedVsProvider !== 0) {
    parts.push(
      `PulsePay holds ${snapshot.storedBalance} ${snapshot.currency} against the issuer's ` +
        `${snapshot.providerBalance} — a difference of ${diff(stored, provider)}`,
    );
  }
  if (storedVsLedger !== 0) {
    parts.push(
      `the card's own ledger implies ${snapshot.ledgerBalance}, a difference of ` +
        `${diff(stored, ledger)} from the stored figure`,
    );
  }
  if (pending > 0) {
    parts.push(`${snapshot.pendingWithdrawalAmount} is in an authorised, unsettled withdrawal`);
  }
  if (minor(snapshot.feeTotal) !== 0) {
    parts.push(
      `fee rows total ${snapshot.feeTotal} and are excluded from the derived figure — ` +
        `this schema does not record which side funded each fee`,
    );
  }

  return {
    drifted: true,
    kinds,
    /*
     * `STORED_ABOVE_PROVIDER` is critical because it is spendable value PulsePay does not
     * have: a withdrawal is validated against the stored figure, so this is the state in
     * which PulsePay pays real naira out against a balance the issuer never held. Everything
     * else is high — wrong, visible to a customer, but not a live route to a loss.
     */
    severity: kinds.includes("STORED_ABOVE_PROVIDER") ? "critical" : "high",
    storedMinusProvider: diff(stored, provider),
    storedMinusLedger: diff(stored, ledger),
    ledgerMinusProvider: diff(ledger, provider),
    detail: parts.join("; "),
  };
}
