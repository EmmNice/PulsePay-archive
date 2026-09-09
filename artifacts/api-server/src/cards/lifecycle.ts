/**
 * Card lifecycle — the single path through which a card's usability may change.
 *
 * ## Why this module exists
 *
 * PulsePay is the customer-facing platform; a third party is the issuer. A card action
 * is NOT complete because a PulsePay row changed — it is complete when the issuer
 * agrees. Before this module the codebase had four different ways of changing a
 * card's state, with three different orderings and two outright divergence bugs:
 *
 *  - `POST /cards/:id/freeze` called the provider then wrote the DB, and on
 *    provider failure returned a bare 500 with the provider's raw message.
 *  - The maintenance cron did the exact opposite: wrote `status: 'frozen'` (and
 *    later `'terminated'`) FIRST, then called the issuer inside a `try` whose `catch`
 *    was a `console.error`. A provider outage therefore left the card recorded as
 *    frozen or terminated in PulsePay while it was still live at the issuer — with
 *    no alert, no retry, and nothing to reconcile from.
 *  - `POST /cards/:id/pin/verify` froze the card after three wrong PIN attempts
 *    with no issuer call at all. The customer was told their card was frozen; the
 *    card was still spendable by whoever was guessing the PIN. (Half-fixed for a
 *    while: the route's guard clause called this module, but the branch that
 *    actually reached the third wrong PIN still wrote `status: 'frozen'` directly,
 *    so an attacker who stopped there left the card live at the issuer.)
 *  - Nothing recorded who asked, what was sent, or what came back.
 *
 * Everything now goes through `transition()`.
 *
 * ## The only provider operations that exist
 *
 * Probed against the provider this deployment actually talks to — a GET returns 405 for a route that
 * exists and 404 for one that does not:
 *
 *   freeze      → POST /cards/{cardId}/freeze      (405, exists)
 *   unfreeze    → POST /cards/{cardId}/unfreeze    (405, exists)
 *   terminate   → POST /cards/{cardId}/terminate   (405, exists)
 *   status read → GET  /cards/{cardId}             (200)
 *
 * This list previously said `/block` and `/unblock` and claimed to have been verified. Both are
 * **404 page not found** at the provider, and the adapter never called them — see the note on
 * `PROVIDER_OPERATION`.
 *
 * The issuer has NO close, cancel, deactivate or reactivate operation, and no
 * separate "delete" distinct from termination. Termination is therefore
 * irreversible, which is why `canTransition` treats it as absorbing and why the
 * archive route is presentation-only rather than pretending to delete anything.
 *
 * ## The ordering, and why
 *
 * 1. Claim: move to the matching `*_pending` state with `syncStatus = PENDING`.
 * 2. Call the issuer.
 * 3. On success: settle to the target state, `syncStatus = CONFIRMED`.
 * 4. On failure: STAY pending, `syncStatus = FAILED` (or `UNKNOWN` if we cannot
 *    tell whether the provider acted), schedule a retry, raise an admin alert.
 *
 * Claiming first is what makes step 4 safe. Every pending state is unusable, so a
 * failed freeze leaves the card unusable — the customer is protected even though
 * we could not reach the issuer. A failed unfreeze leaves it unusable too, which
 * is the correct bias: the cost of a customer retrying is not comparable to the
 * cost of spending from a card we believe may be compromised.
 *
 * We never write a settled state we have not been told is true.
 */

import { and, eq, inArray, lt, or, sql, isNull, desc } from "drizzle-orm";
import { virtualCards, cardLifecycleEvents, users } from "@workspace/db";
import { db } from "../db";
import * as cardAdapter from "../card_provider_adapter";
import { logSecurityEvent } from "../securityTelemetry";
import { logComplianceAudit } from "../compliance";
import {
  canTransition,
  customerMayUnfreeze,
  isPendingStatus,
  isProvisioningStatus,
  normalizeProviderCardStatus,
  targetOf,
  type CardStatus,
  type CardSyncStatus,
  type FreezeReason,
  type PendingCardStatus,
  type SettledCardStatus,
} from "./status";

/**
 * Wrong card PINs allowed before the card is frozen — at the issuer, not just here.
 *
 * Lived as the bare literal `3` in four places in one route handler, which is how
 * the freeze on the third attempt came to take a different code path from the
 * refusal on the fourth.
 */
export const CARD_PIN_ATTEMPT_LIMIT = 3;

export type LifecycleAction = "FREEZE" | "UNFREEZE" | "TERMINATE";
export type ActorType = "CUSTOMER" | "ADMIN" | "FRAUD_ENGINE" | "SYSTEM" | "ISSUER_WEBHOOK";

/**
 * Exact provider operation strings, for the audit trail.
 *
 * ## These were all three wrong, and the audit trail is the wrong place to be wrong
 *
 * They read `POST /cards/{id}/block`, `POST /cards/{id}/unblock` and `DELETE /cards/{id}`, under a
 * docblock asserting they had been "verified against the issuer's own client" and that "nothing here
 * invents an endpoint". Every `card_lifecycle_events` row written since then names a request that was
 * never sent.
 *
 * What the adapter actually issues is `POST /cards/{id}/{operation}` for `freeze` | `unfreeze` |
 * `terminate` — see `SwervAdapter.cardStateCall`. Probed against the provider the deployment really
 * talks to: `/freeze`, `/unfreeze` and `/terminate` answer 405 to a GET, so they exist; `/block` and
 * `/unblock` answer **404 page not found**.
 *
 * This matters precisely when it is read. An engineer investigating a stuck freeze — which is exactly
 * what happened — starts from these rows, goes looking for a `/block` endpoint, finds a 404, and now
 * has a false lead pointing at our request path instead of at the provider's behaviour.
 *
 * `cardLifecycleOperationLabels.test.ts` derives the expected strings from `SwervAdapter`'s own
 * template so the two cannot drift again.
 */
const PROVIDER_OPERATION: Record<LifecycleAction, (cardId: string) => string> = {
  FREEZE: (id) => `POST /cards/${id}/freeze`,
  UNFREEZE: (id) => `POST /cards/${id}/unfreeze`,
  TERMINATE: (id) => `POST /cards/${id}/terminate`,
};

const PENDING_FOR: Record<LifecycleAction, PendingCardStatus> = {
  FREEZE: "freeze_pending",
  UNFREEZE: "unfreeze_pending",
  TERMINATE: "termination_pending",
};

const SETTLED_FOR: Record<LifecycleAction, SettledCardStatus> = {
  FREEZE: "frozen",
  UNFREEZE: "active",
  TERMINATE: "terminated",
};

/** Retry backoff, in minutes, indexed by attempt count. Caps at the last entry. */
const RETRY_BACKOFF_MINUTES = [1, 5, 15, 60, 240];

export interface TransitionRequest {
  cardId: string;
  action: LifecycleAction;
  actorType: ActorType;
  actorId: string;
  /** Mandatory for admin actions — enforced by the route, recorded here. */
  reason?: FreezeReason | null;
  note?: string | null;
  fraudAlertId?: number | null;
  ipAddress?: string | null;
  /**
   * Skip the customer-self-unfreeze policy check. Set only by admin and system
   * callers, who are the ones entitled to lift a risk freeze.
   */
  overridePolicy?: boolean;
}

export interface TransitionResult {
  ok: boolean;
  /** The status now stored, which may be a pending state. */
  status: CardStatus;
  syncStatus: CardSyncStatus;
  /** True when nothing needed doing because the card was already there. */
  alreadySettled: boolean;
  /** Present when the transition was refused rather than attempted. */
  refusal?: { code: string; message: string };
  /** Present when the provider call failed. */
  providerError?: string;
  eventId?: number;
}

/** Thrown for caller mistakes (missing card, forbidden transition). */
export class CardLifecycleError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  constructor(code: string, message: string, httpStatus = 400) {
    super(message);
    this.name = "CardLifecycleError";
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function truncate(value: unknown, max = 1000): string {
  const s =
    typeof value === "string"
      ? value
      : (() => {
          try { return JSON.stringify(value); } catch { return String(value); }
        })();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/**
 * A card the provider does not know about — a locally fabricated mock, or one
 * still awaiting an issuer id. The adapter short-circuits these, so recording the
 * provider outcome as SUCCESS would be a lie. They are marked SKIPPED.
 */
function isProviderBackedCard(cardId: string): boolean {
  return !cardId.startsWith("MOCK-") && !cardId.startsWith("PENDING-");
}

async function recordEvent(row: {
  cardId: string;
  userId: string;
  action: string;
  actorType: string;
  actorId: string;
  reason?: string | null;
  note?: string | null;
  previousStatus: string;
  newStatus: string;
  providerOperation?: string | null;
  providerOutcome?: string | null;
  providerResponse?: string | null;
  syncStatus: string;
  fraudAlertId?: number | null;
  ipAddress?: string | null;
}): Promise<number | undefined> {
  try {
    const [inserted] = await db.insert(cardLifecycleEvents).values(row).returning({ id: cardLifecycleEvents.id });
    return inserted?.id;
  } catch (e: any) {
    // The trail must not be able to block the protective action itself, but a
    // failure to record it is serious enough to shout about.
    console.error(`[CardLifecycle] FAILED to record lifecycle event for ${row.cardId}:`, e?.message);
    return undefined;
  }
}

function nextRetryAt(attempts: number): Date {
  const minutes = RETRY_BACKOFF_MINUTES[Math.min(attempts, RETRY_BACKOFF_MINUTES.length - 1)];
  return new Date(Date.now() + minutes * 60 * 1000);
}

/**
 * Perform a lifecycle transition, keeping PulsePay and the issuer in step.
 *
 * Idempotent: if the card is already in the target settled state, no provider
 * call is made and `alreadySettled` is returned. A network timeout that the
 * caller retries therefore cannot double-terminate a card or bounce it back to
 * active.
 */
export async function transition(req: TransitionRequest): Promise<TransitionResult> {
  const { cardId, action, actorType, actorId } = req;

  const [card] = await db.select().from(virtualCards).where(eq(virtualCards.cardId, cardId));
  if (!card) throw new CardLifecycleError("CARD_NOT_FOUND", "Card not found", 404);

  const previousStatus = card.status;
  const target = SETTLED_FOR[action];
  const pending = PENDING_FOR[action];

  // ── Idempotency ──────────────────────────────────────────────────────────
  // Already where we are being asked to go: say so and touch nothing. This is
  // what makes a retried request after a timeout safe.
  if (previousStatus === target && card.syncStatus === "CONFIRMED") {
    return { ok: true, status: target, syncStatus: "CONFIRMED", alreadySettled: true };
  }

  // ── Terminal state ───────────────────────────────────────────────────────
  if (previousStatus === "terminated" && action !== "TERMINATE") {
    throw new CardLifecycleError(
      "CARD_TERMINATED",
      "This card has been permanently terminated and cannot be changed.",
      409,
    );
  }
  if (!canTransition(previousStatus, target)) {
    throw new CardLifecycleError(
      "TRANSITION_NOT_ALLOWED",
      `A card that is ${previousStatus} cannot become ${target}.`,
      409,
    );
  }

  // ── Policy: who may lift a freeze ────────────────────────────────────────
  // A card frozen for suspected fraud, an admin risk action, a reported device
  // compromise or PIN brute-forcing is frozen precisely because we are not
  // confident the person holding the credentials is the customer. Accepting that
  // same session's unfreeze would make the control decorative.
  if (action === "UNFREEZE" && !req.overridePolicy && !customerMayUnfreeze(card.freezeReason)) {
    const { unfreezeBlockedMessage } = await import("./status");
    return {
      ok: false,
      status: previousStatus as CardStatus,
      syncStatus: card.syncStatus as CardSyncStatus,
      alreadySettled: false,
      refusal: {
        code: "UNFREEZE_REQUIRES_REVIEW",
        message: unfreezeBlockedMessage(card.freezeReason),
      },
    };
  }

  const providerOperation = PROVIDER_OPERATION[action](cardId);

  // ── 1. Claim: go pending BEFORE touching the provider ────────────────────
  // If the process dies after this point, the card is left unusable and the
  // reconciler picks it up. That is the safe direction to fail in.
  await db
    .update(virtualCards)
    .set({
      status: pending,
      syncStatus: "PENDING",
      pendingOperation: providerOperation,
      syncAttempts: 0,
      syncLastError: null,
      syncNextRetryAt: null,
      ...(action === "FREEZE"
        ? { freezeReason: req.reason ?? "CUSTOMER", frozenBy: actorId, frozenAt: new Date() }
        : {}),
      updatedAt: new Date(),
    })
    .where(eq(virtualCards.cardId, cardId));

  // ── 2. Call the issuer ───────────────────────────────────────────────────
  const providerBacked = isProviderBackedCard(cardId);
  /** ACCEPTED: the issuer took the instruction and has not applied it. See the freeze note below. */
  let providerOutcome: "SUCCESS" | "ACCEPTED" | "FAILED" | "SKIPPED" | "UNKNOWN" = "SKIPPED";
  let providerResponse: string | null = null;
  let providerError: string | undefined;

  if (providerBacked) {
    try {
      const cardCurrency = (card.currency === "NGN" ? "NGN" : "USD") as "USD" | "NGN";
      /*
       * The issuer recorded on the card, not the one the currency currently routes
       * to. A card lives at whichever provider created it, and re-resolving by
       * currency would send this card's id to a provider that has never heard of
       * it the moment PROVIDER_CARD_ISSUING_* changes — a 404 that would be
       * recorded as a FAILED freeze on a card still live at its real issuer.
       */
      const issuedBy = (card as { provider?: string | null }).provider ?? null;
      const result =
        action === "FREEZE" ? await cardAdapter.freezeCard(cardId, cardCurrency, issuedBy)
        : action === "UNFREEZE" ? await cardAdapter.unfreezeCard(cardId, cardCurrency, issuedBy)
        : await cardAdapter.terminateCard(cardId, cardCurrency, issuedBy);
      /*
       * ── "Accepted" is not "done" ───────────────────────────────────────────
       *
       * Swerv answers a freeze with `{ "message": "Card frozen is processing" }`, and measured
       * against the live provider the card still read `freeze: false` a minute later. Treating that
       * acknowledgement as a SUCCESS is what made PulsePay write `frozen` / `CONFIRMED` and show a
       * customer a frozen card the issuer would still authorise.
       *
       * The adapter now says which it was. An accepted-but-unapplied instruction takes the same
       * path as an unreachable issuer — the card stays in its unusable `*_pending` status and the
       * reconciler settles it from the provider's own state — but it is NOT a failure, and the two
       * are distinguished in the sync status and the event so an operator reading either can tell
       * "the issuer has not got round to it" from "the issuer refused".
       */
      const acceptedOnly =
        result !== null &&
        typeof result === "object" &&
        (result as { confirmed?: boolean }).confirmed === false;
      providerOutcome = acceptedOnly ? "ACCEPTED" : "SUCCESS";
      providerResponse = truncate(result ?? { ok: true });
    } catch (e: any) {
      // A timeout or aborted request means the provider MAY have acted. Guessing
      // either way is wrong, so it is recorded as UNKNOWN and reconciled by
      // reading the provider's own state later.
      const isIndeterminate =
        e?.name === "AbortError" ||
        /timeout|aborted|ECONNRESET|ETIMEDOUT|socket hang up/i.test(String(e?.message ?? ""));
      providerOutcome = isIndeterminate ? "UNKNOWN" : "FAILED";
      providerError = e?.message ?? "Provider call failed";
      providerResponse = truncate({
        message: e?.message,
        status: e?.status,
        code: e?.code,
        detail: e?.detail,
        operation: e?.operation,
      });
    }
  } else {
    providerResponse = "Card is not provider-backed (mock or pre-issuance); no issuer call made.";
  }

  // ── 3/4. Settle or stay protected ────────────────────────────────────────
  const settled = providerOutcome === "SUCCESS" || providerOutcome === "SKIPPED";
  const syncStatus: CardSyncStatus = settled
    ? "CONFIRMED"
    : providerOutcome === "UNKNOWN"
      ? "UNKNOWN"
      : // ACCEPTED is PENDING, not FAILED: the issuer has the instruction and has not applied it.
        // Calling it FAILED would put a working provider on a failure backoff and would read, to
        // anyone looking at the row, as a refusal that never happened.
        providerOutcome === "ACCEPTED"
        ? "PENDING"
        : "FAILED";

  if (settled) {
    await db
      .update(virtualCards)
      .set({
        status: target,
        syncStatus: "CONFIRMED",
        providerStatus: target,
        statusSyncedAt: new Date(),
        pendingOperation: null,
        syncAttempts: 0,
        syncLastError: null,
        syncNextRetryAt: null,
        // Clearing the freeze provenance on a successful unfreeze keeps the
        // "who froze this and why" fields meaningful rather than stale.
        ...(action === "UNFREEZE" ? { freezeReason: null, frozenBy: null, frozenAt: null } : {}),
        updatedAt: new Date(),
      })
      .where(eq(virtualCards.cardId, cardId));
  } else {
    const attempts = (card.syncAttempts ?? 0) + 1;
    await db
      .update(virtualCards)
      .set({
        // Status stays PENDING — and therefore unusable. We do not claim a state
        // the issuer has not confirmed.
        syncStatus,
        syncAttempts: attempts,
        /*
         * For an ACCEPTED instruction there is no error, so recording one would put a fiction in the
         * column an operator reads first. What is worth keeping is the provider's own words, which
         * are the whole reason this branch was reached.
         */
        syncLastError: truncate(
          providerOutcome === "ACCEPTED"
            ? `Issuer accepted but has not applied it yet: ${providerResponse ?? "no detail"}`
            : (providerError ?? "unknown"),
          500,
        ),
        syncNextRetryAt: nextRetryAt(attempts),
        updatedAt: new Date(),
      })
      .where(eq(virtualCards.cardId, cardId));

    /*
     * An unreachable or refusing issuer on a protective action is a risk event, not a log line.
     * Someone has to know the card may still be live.
     *
     * ACCEPTED is separated out and rated lower on purpose. It is the normal shape of an
     * asynchronous provider — the instruction is in their hands — and rating it `critical` would
     * bury the genuine failures under routine traffic, which is how an alert stops being read.
     * It is still recorded, because "accepted" that never becomes "applied" is exactly the case
     * where a customer believes a compromised card is blocked and it is not.
     */
    logSecurityEvent("card_provider_sync_failed", {
      userId: card.userId,
      endpoint: providerOperation,
      severity:
        providerOutcome === "ACCEPTED" ? "low" : action === "UNFREEZE" ? "medium" : "critical",
      details:
        providerOutcome === "ACCEPTED"
          ? `${action} on ${cardId} was accepted by the issuer but is not applied yet; the card ` +
            `stays unusable until it is confirmed. Provider said: ${providerResponse ?? "nothing"}`
          : `${action} on ${cardId} could not be confirmed with the issuer (${providerOutcome}): ${providerError ?? "unknown"}`,
    });
  }

  const eventId = await recordEvent({
    cardId,
    userId: card.userId,
    action,
    actorType,
    actorId,
    reason: req.reason ?? null,
    note: req.note ?? null,
    previousStatus,
    newStatus: settled ? target : pending,
    providerOperation,
    providerOutcome,
    providerResponse,
    syncStatus,
    fraudAlertId: req.fraudAlertId ?? null,
    ipAddress: req.ipAddress ?? null,
  });

  // Admin and automated actions on a customer's card belong in the compliance
  // trail as well as the card one.
  if (actorType === "ADMIN" || actorType === "FRAUD_ENGINE") {
    await logComplianceAudit({
      actorId,
      actionType: `CARD_${action}`,
      provider: "CARD_PROVIDER",
      payload: {
        cardId,
        subjectUserId: card.userId,
        reason: req.reason ?? null,
        note: req.note ?? null,
        previousStatus,
        newStatus: settled ? target : pending,
        providerOperation,
        providerOutcome,
        fraudAlertId: req.fraudAlertId ?? null,
      },
      severity: settled ? "WARNING" : "CRITICAL",
    });
  }

  return {
    ok: settled,
    status: settled ? target : pending,
    syncStatus,
    alreadySettled: false,
    providerError,
    eventId,
  };
}

// ── Reconciliation ──────────────────────────────────────────────────────────

export interface ReconcileOutcome {
  cardId: string;
  /** settled | still_pending | provider_unreachable | diverged_corrected */
  result: string;
  localStatus: string;
  providerStatus?: string | null;
}

/**
 * Ask the issuer what it actually thinks, and make PulsePay agree.
 *
 * Used for cards stuck in a pending state and for periodic drift detection. This
 * is the mechanism that makes "fail pending" recoverable rather than permanent:
 * a failed freeze is retried, and a freeze that actually succeeded before the
 * response was lost is detected and settled without a second provider call.
 */
export async function reconcileCard(cardId: string): Promise<ReconcileOutcome> {
  const [card] = await db.select().from(virtualCards).where(eq(virtualCards.cardId, cardId));
  if (!card) throw new CardLifecycleError("CARD_NOT_FOUND", "Card not found", 404);

  if (!isProviderBackedCard(cardId)) {
    // Nothing upstream to compare against. Settle any pending state locally so
    // the card does not sit unusable forever.
    if (isPendingStatus(card.status)) {
      const target = targetOf(card.status as PendingCardStatus);
      await db.update(virtualCards)
        .set({ status: target, syncStatus: "CONFIRMED", pendingOperation: null, updatedAt: new Date() })
        .where(eq(virtualCards.cardId, cardId));
      return { cardId, result: "settled", localStatus: target };
    }
    return { cardId, result: "settled", localStatus: card.status };
  }

  let providerCard: any;
  try {
    // Same reasoning as the transition path: ask the issuer that holds the card.
    providerCard = await cardAdapter.getCard(
      cardId,
      (card.currency === "NGN" ? "NGN" : "USD") as "USD" | "NGN",
      (card as { provider?: string | null }).provider ?? null,
    );
  } catch (e: any) {
    await db.update(virtualCards)
      .set({
        syncStatus: card.syncStatus === "CONFIRMED" ? "UNKNOWN" : card.syncStatus,
        syncAttempts: (card.syncAttempts ?? 0) + 1,
        syncLastError: truncate(e?.message ?? "status read failed", 500),
        syncNextRetryAt: nextRetryAt((card.syncAttempts ?? 0) + 1),
        updatedAt: new Date(),
      })
      .where(eq(virtualCards.cardId, cardId));
    return { cardId, result: "provider_unreachable", localStatus: card.status };
  }

  // `cardAdapter.getCard` swallows errors and returns null. A null here means we
  // still do not know, so it must not be read as "no longer exists".
  if (!providerCard) {
    await db.update(virtualCards)
      .set({
        syncAttempts: (card.syncAttempts ?? 0) + 1,
        syncNextRetryAt: nextRetryAt((card.syncAttempts ?? 0) + 1),
        updatedAt: new Date(),
      })
      .where(eq(virtualCards.cardId, cardId));
    return { cardId, result: "provider_unreachable", localStatus: card.status };
  }

  const reportedRaw = providerCard.status ?? providerCard.cardStatus ?? null;
  const reported = normalizeProviderCardStatus(reportedRaw);

  if (!reported) {
    // Unrecognised provider vocabulary: record it verbatim, change nothing.
    await db.update(virtualCards)
      .set({
        providerStatus: reportedRaw ? String(reportedRaw).slice(0, 64) : null,
        statusSyncedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(virtualCards.cardId, cardId));
    return { cardId, result: "still_pending", localStatus: card.status, providerStatus: reportedRaw };
  }

  const wasPending = isPendingStatus(card.status);
  const target = wasPending ? targetOf(card.status as PendingCardStatus) : null;

  // The pending operation landed after all — the response was simply lost.
  if (wasPending && reported === target) {
    await db.update(virtualCards)
      .set({
        status: reported,
        syncStatus: "CONFIRMED",
        providerStatus: String(reportedRaw).slice(0, 64),
        statusSyncedAt: new Date(),
        pendingOperation: null,
        syncAttempts: 0,
        syncLastError: null,
        syncNextRetryAt: null,
        ...(reported === "active" ? { freezeReason: null, frozenBy: null, frozenAt: null } : {}),
        updatedAt: new Date(),
      })
      .where(eq(virtualCards.cardId, cardId));
    await recordEvent({
      cardId, userId: card.userId, action: "RECONCILE", actorType: "SYSTEM", actorId: "SYSTEM",
      previousStatus: card.status, newStatus: reported,
      providerOperation: `GET /cards/${cardId}`, providerOutcome: "SUCCESS",
      providerResponse: truncate({ status: reportedRaw }), syncStatus: "CONFIRMED",
    });
    return { cardId, result: "settled", localStatus: reported, providerStatus: reportedRaw };
  }

  /*
   * The card has finished being issued.
   *
   * This is a normal activation, not the issuer disagreeing with us: a card in
   * `pending` was never claimed to be in any other state. Before this branch
   * existed the settle fell through to the divergence handler below, which logged
   * a HIGH-severity `card_state_diverged` event and an audit row reading "Local
   * state corrected to match the issuer" for every single asynchronously-issued
   * card. Routine issuance would then have been the dominant source of an alert
   * that exists to catch a genuinely unexpected issuer-side change — and an alert
   * channel full of routine traffic stops being read.
   */
  // No `reported !== card.status` guard: `reported` is a SettledCardStatus and
  // `card.status` is narrowed to "pending" here, so they can never be equal. The
  // compiler rejects the comparison for exactly that reason.
  if (isProvisioningStatus(card.status)) {
    await db.update(virtualCards)
      .set({
        status: reported,
        syncStatus: "CONFIRMED",
        providerStatus: String(reportedRaw).slice(0, 64),
        statusSyncedAt: new Date(),
        pendingOperation: null,
        syncAttempts: 0,
        syncLastError: null,
        syncNextRetryAt: null,
        updatedAt: new Date(),
      })
      .where(eq(virtualCards.cardId, cardId));
    await recordEvent({
      cardId, userId: card.userId, action: "RECONCILE", actorType: "ISSUER_WEBHOOK", actorId: "SYSTEM",
      previousStatus: card.status, newStatus: reported,
      providerOperation: `GET /cards/${cardId}`, providerOutcome: "SUCCESS",
      providerResponse: truncate({ status: reportedRaw }), syncStatus: "CONFIRMED",
      note: "Issuance completed at the issuer.",
    });
    return { cardId, result: "settled", localStatus: reported, providerStatus: reportedRaw };
  }

  // Provider disagrees with our settled state. The issuer is authoritative about
  // its own card, so we follow it — subject to termination being absorbing.
  if (!wasPending && reported !== card.status && canTransition(card.status, reported)) {
    await db.update(virtualCards)
      .set({
        status: reported,
        syncStatus: "CONFIRMED",
        providerStatus: String(reportedRaw).slice(0, 64),
        statusSyncedAt: new Date(),
        freezeReason: reported === "active" ? null : (card.freezeReason ?? "ISSUER"),
        updatedAt: new Date(),
      })
      .where(eq(virtualCards.cardId, cardId));
    await recordEvent({
      cardId, userId: card.userId, action: "RECONCILE", actorType: "ISSUER_WEBHOOK", actorId: "SYSTEM",
      reason: "ISSUER", previousStatus: card.status, newStatus: reported,
      providerOperation: `GET /cards/${cardId}`, providerOutcome: "SUCCESS",
      providerResponse: truncate({ status: reportedRaw }), syncStatus: "CONFIRMED",
      note: "Local state corrected to match the issuer.",
    });
    logSecurityEvent("card_state_diverged", {
      userId: card.userId,
      endpoint: `GET /cards/${cardId}`,
      severity: "high",
      details: `PulsePay had ${card.status}, issuer reported ${reported}. Local state corrected.`,
    });
    return { cardId, result: "diverged_corrected", localStatus: reported, providerStatus: reportedRaw };
  }

  // Still pending and the provider has not moved: retry the operation itself.
  if (wasPending) {
    const attempts = (card.syncAttempts ?? 0) + 1;
    await db.update(virtualCards)
      .set({
        providerStatus: String(reportedRaw).slice(0, 64),
        statusSyncedAt: new Date(),
        syncAttempts: attempts,
        syncNextRetryAt: nextRetryAt(attempts),
        updatedAt: new Date(),
      })
      .where(eq(virtualCards.cardId, cardId));
    return { cardId, result: "still_pending", localStatus: card.status, providerStatus: reportedRaw };
  }

  // Agreed. Record the confirmation so staleness is measurable.
  await db.update(virtualCards)
    .set({
      syncStatus: "CONFIRMED",
      providerStatus: String(reportedRaw).slice(0, 64),
      statusSyncedAt: new Date(),
    })
    .where(eq(virtualCards.cardId, cardId));
  return { cardId, result: "settled", localStatus: card.status, providerStatus: reportedRaw };
}

/**
 * Cards the reconciler should look at: anything not confirmed, plus anything
 * stuck in a pending state, once its backoff has elapsed.
 */
export async function findCardsNeedingSync(limit = 50) {
  return db
    .select()
    .from(virtualCards)
    .where(
      and(
        or(
          inArray(virtualCards.syncStatus, ["PENDING", "FAILED", "UNKNOWN"]),
          inArray(virtualCards.status, ["freeze_pending", "unfreeze_pending", "termination_pending"]),
        ),
        or(isNull(virtualCards.syncNextRetryAt), lt(virtualCards.syncNextRetryAt, new Date())),
      ),
    )
    .orderBy(virtualCards.syncNextRetryAt)
    .limit(limit);
}

/**
 * Retry a stuck operation: re-read the provider first (cheap, and may settle it
 * for free), and only re-issue the write if the provider still has not moved.
 * Re-issuing block/unblock is safe because both are idempotent at the provider;
 * DELETE is idempotent in effect too, since a card already gone stays gone.
 */
export async function retryPendingCard(cardId: string): Promise<ReconcileOutcome> {
  const outcome = await reconcileCard(cardId);
  if (outcome.result !== "still_pending") return outcome;

  const [card] = await db.select().from(virtualCards).where(eq(virtualCards.cardId, cardId));
  if (!card || !isPendingStatus(card.status)) return outcome;

  const action: LifecycleAction =
    card.status === "freeze_pending" ? "FREEZE"
    : card.status === "unfreeze_pending" ? "UNFREEZE"
    : "TERMINATE";

  const result = await transition({
    cardId,
    action,
    actorType: "SYSTEM",
    actorId: "SYSTEM",
    reason: (card.freezeReason as FreezeReason | null) ?? null,
    note: `Automatic retry (attempt ${(card.syncAttempts ?? 0) + 1})`,
    overridePolicy: true,
  });

  return {
    cardId,
    result: result.ok ? "settled" : "still_pending",
    localStatus: result.status,
  };
}

/** Every lifecycle event for one card, newest first. For admin investigation. */
export async function cardHistory(cardId: string, limit = 100) {
  return db
    .select()
    .from(cardLifecycleEvents)
    .where(eq(cardLifecycleEvents.cardId, cardId))
    .orderBy(desc(cardLifecycleEvents.createdAt))
    .limit(limit);
}

/**
 * Freeze every live card a user holds. Used by the lost-device response, where
 * the customer cannot be assumed to know which cards are at risk.
 */
export async function freezeAllCardsForUser(opts: {
  userId: string;
  actorType: ActorType;
  actorId: string;
  reason: FreezeReason;
  note?: string;
  ipAddress?: string | null;
}): Promise<TransitionResult[]> {
  const cards = await db
    .select({ cardId: virtualCards.cardId })
    .from(virtualCards)
    .where(and(eq(virtualCards.userId, opts.userId), inArray(virtualCards.status, ["active", "unfreeze_pending"])));

  const results: TransitionResult[] = [];
  for (const c of cards) {
    try {
      results.push(
        await transition({
          cardId: c.cardId,
          action: "FREEZE",
          actorType: opts.actorType,
          actorId: opts.actorId,
          reason: opts.reason,
          note: opts.note,
          ipAddress: opts.ipAddress,
        }),
      );
    } catch (e: any) {
      // One card failing must not stop the others being protected.
      console.error(`[CardLifecycle] freezeAll: ${c.cardId} failed:`, e?.message);
    }
  }
  return results;
}
