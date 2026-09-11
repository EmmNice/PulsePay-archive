/**
 * A 200 from Swerv's fund endpoint was not the same thing as a funded card.
 *
 * ## The defect
 *
 * `SwervAdapter.fundVirtualCard` typed the response as `SwervSuccessResponse` — `{ message }` —
 * and discarded it. The only thing that could fail a funding was an HTTP-level throw, so a 200
 * whose body said `status: "FAILED"` was recorded as a completed funding. Because the route
 * debits the wallet BEFORE calling the issuer and then increments `virtual_cards.balance`
 * locally, a declined funding produced spendable card balance in PulsePay's books that did not
 * exist at the issuer, against money already taken from the customer.
 *
 * `SwervTransactionEnvelope` was already defined and already documented as the "body of
 * `POST /cards/{id}/fund` and `/withdraw`". Withdraw used it. Fund never did.
 *
 * ## Why Swerv's answer made reading it necessary
 *
 * Swerv confirmed on 2026-09-01 that fund is SYNCHRONOUS: `COMPLETED` in the response means the
 * card balance is already updated on their side. That makes the response authoritative — there
 * is no later webhook that would have corrected a wrong reading, which is what the old code was
 * implicitly relying on.
 *
 * ## Why three outcomes
 *
 * A boolean forces every non-`COMPLETED` answer into "failed", and "failed" refunds. The refund
 * is the dangerous direction: refunding a funding Swerv applied leaves the card funded at the
 * issuer AND the customer's naira returned. So an unknown outcome must keep the debit and
 * escalate, exactly as `isIndeterminate` retains the hold on the withdrawal path.
 */
import { describe, it, expect } from "vitest";

import {
  classifyFundResponse,
  confirmFundingInLedger,
  fundingDefinitelyFailed,
  SwervFundNotSettledError,
  SWERV_FUND_SETTLED_STATUS,
  SWERV_FUND_FAILED_STATUSES,
  SWERV_FUND_LEDGER_CONFIRMED_STATUSES,
} from "../fundSettlement.js";
import type { SwervTransactionEnvelope } from "../types.js";

const settled: SwervTransactionEnvelope = {
  message: "ok",
  transaction: {
    id: "txn_001",
    reference: "SWV-001",
    status: "COMPLETED",
    category: "funding",
    type: "CREDIT",
  },
};

describe("a COMPLETED funding is settled", () => {
  it("is what Swerv confirmed, spelled once", () => {
    expect(SWERV_FUND_SETTLED_STATUS).toBe("COMPLETED");
  });

  it("settles and carries both identifiers", () => {
    const result = classifyFundResponse(settled);
    expect(result.kind).toBe("settled");
    if (result.kind !== "settled") return;
    expect(result.providerTransactionId).toBe("txn_001");
    expect(result.providerReference).toBe("SWV-001");
    expect(result.providerStatus).toBe("COMPLETED");
  });

  it("accepts any casing", () => {
    for (const status of ["completed", "Completed", "COMPLETED", " completed "]) {
      const result = classifyFundResponse({ transaction: { status } });
      expect(result.kind, status).toBe("settled");
    }
  });

  it("settles even when the ids are absent, because the STATUS is the settlement", () => {
    /*
     * The id is only needed to stop the webhook double-crediting. Refusing to settle without one
     * would turn a missing convenience into a failed funding, which is a much worse outcome than
     * a funding the webhook might credit twice.
     */
    const result = classifyFundResponse({ transaction: { status: "COMPLETED" } });
    expect(result.kind).toBe("settled");
    if (result.kind !== "settled") return;
    expect(result.providerTransactionId).toBeNull();
    expect(result.providerReference).toBeNull();
  });

  it("normalises a blank id to null rather than an empty string", () => {
    // An empty string would later look like a real correlation key and match nothing.
    const result = classifyFundResponse({ transaction: { status: "COMPLETED", id: "   ", reference: "" } });
    if (result.kind !== "settled") throw new Error("expected settled");
    expect(result.providerTransactionId).toBeNull();
    expect(result.providerReference).toBeNull();
  });
});

describe("a named terminal status is a definite failure", () => {
  it.each([...SWERV_FUND_FAILED_STATUSES])("%s refunds", (status) => {
    const result = classifyFundResponse({ transaction: { status } });
    expect(result.kind).toBe("failed");
    if (result.kind !== "failed") return;
    expect(result.providerStatus).toBe(status);
    expect(result.reason).toContain(status);
  });

  it("covers the statuses a provider actually uses to decline", () => {
    for (const status of ["FAILED", "DECLINED", "REVERSED"]) {
      expect(SWERV_FUND_FAILED_STATUSES.has(status), status).toBe(true);
    }
  });

  it("accepts both spellings of cancelled, because providers disagree about the l", () => {
    expect(classifyFundResponse({ transaction: { status: "CANCELLED" } }).kind).toBe("failed");
    expect(classifyFundResponse({ transaction: { status: "CANCELED" } }).kind).toBe("failed");
  });
});

describe("everything else is indeterminate, and must not refund", () => {
  it.each(["PENDING", "PROCESSING", "IN_PROGRESS", "QUEUED", "SOMETHING_NEW", "ok"])(
    "%s is indeterminate",
    (status) => {
      const result = classifyFundResponse({ transaction: { status } });
      expect(result.kind).toBe("indeterminate");
    },
  );

  it("treats APPROVED as indeterminate, not settled", () => {
    /*
     * `mapSwervTransactionStatus` maps APPROVED to SUCCESS, which is right for displaying a
     * webhook event and too broad for deciding whether PulsePay may create card balance. An
     * authorisation is not a settlement, and APPROVED is not what Swerv named.
     */
    expect(classifyFundResponse({ transaction: { status: "APPROVED" } }).kind).toBe("indeterminate");
  });

  it("treats a transaction with no status as indeterminate", () => {
    const result = classifyFundResponse({ transaction: { id: "txn_001" } });
    expect(result.kind).toBe("indeterminate");
    if (result.kind !== "indeterminate") return;
    expect(result.reason).toContain("no status");
  });

  it("treats a body with no transaction as indeterminate — the exact old fixture", () => {
    /*
     * `{ message: "ok" }` is what the tests used to mock for a successful funding, and what the
     * old code accepted. Fund is not one of Swerv's message-only endpoints, so an empty body
     * here is an anomaly rather than a convention, and reading an anomaly as success is what
     * created card balance nobody could prove existed.
     */
    const result = classifyFundResponse({ message: "ok" });
    expect(result.kind).toBe("indeterminate");
    if (result.kind !== "indeterminate") return;
    expect(result.reason).toContain("no transaction object");
  });

  it("treats undefined and null as indeterminate", () => {
    // SwervClient returns undefined for an empty 200.
    expect(classifyFundResponse(undefined).kind).toBe("indeterminate");
    expect(classifyFundResponse(null).kind).toBe("indeterminate");
  });

  it("never throws on a malformed envelope", () => {
    /*
     * This runs immediately after the customer's wallet has been debited. Throwing on a shape
     * surprise would turn a readable provider answer into an unhandled failure at the worst
     * possible moment.
     */
    for (const bad of [{}, { transaction: null }, { transaction: 42 }, { transaction: { status: 7 } }] as unknown[]) {
      expect(() => classifyFundResponse(bad as SwervTransactionEnvelope)).not.toThrow();
      expect(classifyFundResponse(bad as SwervTransactionEnvelope).kind).toBe("indeterminate");
    }
  });
});

describe("the error a caller has to branch on", () => {
  it("reports a definite failure for a named terminal status", () => {
    const err = new SwervFundNotSettledError({
      kind: "failed",
      providerStatus: "DECLINED",
      reason: "declined",
      providerTransactionId: null,
      providerReference: null,
    });
    expect(err.isDefiniteFailure).toBe(true);
    expect(fundingDefinitelyFailed(err)).toBe(true);
  });

  it("does NOT report a definite failure for an unknown outcome", () => {
    const err = new SwervFundNotSettledError({
      kind: "indeterminate",
      providerStatus: "PENDING",
      reason: "pending",
      providerTransactionId: null,
      providerReference: null,
    });
    expect(err.isDefiniteFailure).toBe(false);
    expect(fundingDefinitelyFailed(err)).toBe(false);
  });

  it("does not report a definite failure for a transport error", () => {
    /*
     * The default that matters. A timeout, a socket reset, a 502, a DNS failure — none of them
     * says whether Swerv applied the funding, and Swerv having confirmed funding is synchronous
     * means it may well have. Anything that is not an explicitly classified terminal status must
     * fall on the do-not-refund side.
     */
    for (const err of [
      new Error("socket hang up"),
      new Error("ETIMEDOUT"),
      { status: 502 },
      undefined,
      null,
      "a string",
    ]) {
      expect(fundingDefinitelyFailed(err), String(err)).toBe(false);
    }
  });

  it("carries the settlement so the caller can report the reason", () => {
    const err = new SwervFundNotSettledError({
      kind: "indeterminate",
      providerStatus: "PENDING",
      reason: "the card issuer reported the funding as PENDING, which is not a settled state",
      providerTransactionId: null,
      providerReference: null,
    });
    expect(err.settlement.reason).toContain("PENDING");
    expect(err.name).toBe("SwervFundNotSettledError");
    // An Error, so an unprepared catch block still logs something meaningful.
    expect(err).toBeInstanceOf(Error);
  });
});

describe("funding and withdrawal are deliberately NOT symmetric", () => {
  it("COMPLETED settles a funding, which is the opposite of withdrawal", async () => {
    /*
     * Withdraw's 200 means "processing has started, not final settlement" — Swerv confirmed that
     * separately — and it settles on a `WITHDRAW` + `COMPLETED` webhook. Fund settles in its own
     * response. The instinct to make the two consistent would have been wrong in both
     * directions, so the asymmetry is pinned here and in SwervAdapter.test.ts.
     */
    expect(classifyFundResponse(settled).kind).toBe("settled");

    const { SwervAdapter } = await import("../../SwervAdapter.js");
    expect(new SwervAdapter().withdrawalSettlement).toBe("CONFIRMED_BY_WEBHOOK");
  });
});


describe("the identifiers on a NON-settled outcome", () => {
  /**
   * These were dropped, and that omission is what made an unresolved funding unresolvable.
   *
   * Swerv answer a PROCESSING fund call with a full transaction object — PROVIDER VERIFIED on
   * 2026-09-09 against the sandbox:
   *
   *     POST /cards/{id}/fund {"amount":500}
   *     → 200 {"message":"Card funding is processing",
   *            "transaction":{"id":"txn_qNCUfMLaQpkuDQt5f5br",
   *                           "reference":"ref_CtwaxBewswESpHeKjby2",
   *                           "status":"PROCESSING"}}
   *
   * Without those two values the reconciler can only match a later provider transaction by
   * amount and time window, and two fundings of the same amount minutes apart are
   * indistinguishable that way. A refund decision may not rest on that, so
   * `decideFundingAction` refuses to make one — which means dropping these fields did not
   * merely lose data, it removed the only path to an automatic resolution.
   */
  const processingEnvelope = {
    message: "Card funding is processing",
    transaction: {
      id: "txn_qNCUfMLaQpkuDQt5f5br",
      reference: "ref_CtwaxBewswESpHeKjby2",
      status: "PROCESSING",
    },
  } as never;

  it("carries the transaction id and reference through an indeterminate outcome", () => {
    const settlement = classifyFundResponse(processingEnvelope);
    expect(settlement.kind).toBe("indeterminate");
    if (settlement.kind === "settled") throw new Error("expected indeterminate");
    expect(settlement.providerTransactionId).toBe("txn_qNCUfMLaQpkuDQt5f5br");
    expect(settlement.providerReference).toBe("ref_CtwaxBewswESpHeKjby2");
  });

  it("carries them through a definite failure too", () => {
    const settlement = classifyFundResponse({
      transaction: { id: "txn_failed", reference: "ref_failed", status: "FAILED" },
    } as never);
    expect(settlement.kind).toBe("failed");
    if (settlement.kind === "settled") throw new Error("expected failed");
    expect(settlement.providerTransactionId).toBe("txn_failed");
    expect(settlement.providerReference).toBe("ref_failed");
  });

  it("reports null rather than an empty string when the issuer sends neither", () => {
    /*
     * `null` and `""` behave differently downstream: the reconciler treats a null identifier
     * as "no deterministic match is possible" and refuses to decide, whereas an empty string
     * would be compared against the provider's history and match nothing — the same outcome
     * reached by accident instead of on purpose.
     */
    const settlement = classifyFundResponse({
      transaction: { id: "", reference: "   ", status: "PROCESSING" },
    } as never);
    if (settlement.kind === "settled") throw new Error("expected indeterminate");
    expect(settlement.providerTransactionId).toBeNull();
    expect(settlement.providerReference).toBeNull();
  });
});


/**
 * Confirming a PROCESSING funding against the issuer's own ledger.
 *
 * ## The defect
 *
 * Everything above reads ONE response correctly, and there is a fact about that response nobody
 * had connected to the customer: `COMPLETED` is not what the fund endpoint returns. It returns
 * `PROCESSING`, verified on a live sandbox card for both currencies, and then settles within
 * seconds. So `classifyFundResponse` answered `indeterminate` on every single top-up, the route
 * took its 202 branch on every single top-up, and every customer was told "we are still
 * confirming this" — including the overwhelming majority whose money had already landed.
 *
 * The success branch, the funded receipt and the confirmation were unreachable in production. A
 * customer of this platform had never once seen a card funding confirmed.
 *
 * ## Why the fix is not `SWERV_FUND_SETTLED_STATUS = "PROCESSING"`
 *
 * Because `settled` is the permission to CREATE CARD BALANCE, and `PROCESSING` is the issuer
 * saying it has not decided. Crediting on it is phantom money — spendable before anyone notices —
 * which is the exact defect this module was written to stop. The status being the common one does
 * not make it proven.
 *
 * So the funding is PROVEN instead: the record is located in the issuer's own card ledger by the
 * identifier the fund call returned, and settles only if that record reports a terminal success.
 * The bar for creating balance is unchanged. Only the evidence is: a second read rather than an
 * assumption about the first.
 */
describe("confirming a funding against the issuer's card ledger", () => {
  const IDS = ["txn_abc", "ref_abc"];

  it("confirms when a record matching the transaction id reports COMPLETED", () => {
    const outcome = confirmFundingInLedger(
      [{ id: "txn_other", status: "COMPLETED" }, { id: "txn_abc", status: "COMPLETED" }],
      IDS,
    );
    expect(outcome.kind).toBe("confirmed");
    if (outcome.kind !== "confirmed") return;
    expect(outcome.providerStatus).toBe("COMPLETED");
  });

  it("matches on the REFERENCE too, not just the id", () => {
    /*
     * The fund response mints two keys — a `txn_…` and a `ref_…` — and the ledger may key the
     * same movement by either. `swervWebhook`'s dedupe compared only one of the pair and
     * silently matched nothing for months; this is the same trap, so both are checked.
     */
    const outcome = confirmFundingInLedger([{ reference: "ref_abc", status: "SUCCESS" }], IDS);
    expect(outcome.kind).toBe("confirmed");
  });

  it("reports the LEDGER's status, not the PROCESSING we started from", () => {
    /*
     * This value is written to `card_transactions` and the audit trail. Recording `PROCESSING`
     * beside a credited balance would misdescribe the evidence the credit rests on.
     */
    const outcome = confirmFundingInLedger([{ id: "txn_abc", status: "approved" }], IDS);
    if (outcome.kind !== "confirmed") throw new Error("expected confirmed");
    expect(outcome.providerStatus).toBe("APPROVED");
  });

  it("accepts exactly COMPLETED, SUCCESS and APPROVED — the reconciler's set, not a wider one", () => {
    /*
     * Deliberately identical to `classifyProviderFundingRecord` in `cards/fundingVerdict.ts`,
     * which reads this same ledger two minutes later. If the in-request confirmation and the
     * sweep could disagree about what one record means, a funding could settle one way now and
     * the other way later.
     */
    expect([...SWERV_FUND_LEDGER_CONFIRMED_STATUSES].sort()).toEqual([
      "APPROVED",
      "COMPLETED",
      "SUCCESS",
    ]);
  });

  it("does NOT confirm a funding that is still processing", () => {
    const outcome = confirmFundingInLedger([{ id: "txn_abc", status: "PROCESSING" }], IDS);
    expect(outcome.kind).toBe("not-confirmed");
    if (outcome.kind !== "not-confirmed") return;
    expect(outcome.reason).toMatch(/PROCESSING/);
  });

  it("does NOT turn a ledger refusal into a failure — a refund is not this function's decision", () => {
    /*
     * The load-bearing safety rule. Seeing DECLINED looks like grounds to refund, and it is not:
     * refunding is the dangerous direction, and refunding a funding the issuer actually applied
     * leaves the card funded AND the naira returned. A refund decision belongs to the
     * reconciler, which has a grace period, a retry budget and a human for `FLAG_FOR_REFUND`.
     *
     * So every non-success is the SAME outcome — `not-confirmed` — and this function has exactly
     * one direction it can move money in: the one where the issuer has already been paid.
     */
    for (const status of ["DECLINED", "FAILED", "REVERSED", "CANCELLED", "EXPIRED"]) {
      const outcome = confirmFundingInLedger([{ id: "txn_abc", status }], IDS);
      expect(outcome.kind, `${status} must not confirm`).toBe("not-confirmed");
      if (outcome.kind !== "not-confirmed") continue;
      expect(outcome.reason, `${status} must be named in the reason`).toContain(status);
    }
  });

  it("refuses to confirm without an identifier, however suggestive the ledger looks", () => {
    /*
     * The other load-bearing rule: an identifier match is MANDATORY, never amount-and-time. Two
     * ₦1,000 top-ups a minute apart are indistinguishable by amount, and settling one on the
     * other's evidence would credit a funding that never happened. Same rule
     * `decideFundingAction` enforces with `matchedOnProviderIdentifier`.
     */
    const ledgerFullOfSuccesses = [
      { id: "txn_1", status: "COMPLETED" },
      { id: "txn_2", status: "COMPLETED" },
    ];
    for (const identifiers of [[], [null], [undefined], [""], ["   "]]) {
      const outcome = confirmFundingInLedger(ledgerFullOfSuccesses, identifiers);
      expect(outcome.kind).toBe("not-confirmed");
      if (outcome.kind !== "not-confirmed") continue;
      expect(outcome.reason).toMatch(/no identifier/i);
    }
  });

  it("does not match an empty ledger identifier against an empty search key", () => {
    /*
     * A blank on both sides must not be a match. `classifyFundResponse` already normalises `""`
     * to `null` for this reason; this is the same guard one layer down, because a match here
     * credits money.
     */
    expect(confirmFundingInLedger([{ id: "", reference: "  ", status: "COMPLETED" }], IDS).kind).toBe(
      "not-confirmed",
    );
  });

  it("does not confirm when the funding is simply not in the ledger yet", () => {
    const outcome = confirmFundingInLedger([{ id: "txn_someone_else", status: "COMPLETED" }], IDS);
    expect(outcome.kind).toBe("not-confirmed");
    if (outcome.kind !== "not-confirmed") return;
    expect(outcome.reason).toMatch(/no ledger record matches/i);
  });

  it("treats a matching record with no status as unproven", () => {
    for (const status of [undefined, null, "", "   "]) {
      const outcome = confirmFundingInLedger([{ id: "txn_abc", status }], IDS);
      expect(outcome.kind).toBe("not-confirmed");
    }
  });

  it("handles an empty ledger without throwing", () => {
    // This runs immediately after a wallet debit. Throwing here would be the worst moment.
    expect(confirmFundingInLedger([], IDS).kind).toBe("not-confirmed");
  });
});
