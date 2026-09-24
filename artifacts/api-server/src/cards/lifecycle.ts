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

export const CARD_PIN_ATTEMPT_LIMIT = 3;

export type LifecycleAction = "FREEZE" | "UNFREEZE" | "TERMINATE";
export type ActorType = "CUSTOMER" | "ADMIN" | "FRAUD_ENGINE" | "SYSTEM" | "ISSUER_WEBHOOK";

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

const RETRY_BACKOFF_MINUTES = [1, 5, 15, 60, 240];

export interface TransitionRequest {
  cardId: string;
  action: LifecycleAction;
  actorType: ActorType;
  actorId: string;
  reason?: FreezeReason | null;
  note?: string | null;
  fraudAlertId?: number | null;
  ipAddress?: string | null;
  overridePolicy?: boolean;
}

export interface TransitionResult {
  ok: boolean;
  status: CardStatus;
  syncStatus: CardSyncStatus;
  alreadySettled: boolean;
  refusal?: { code: string; message: string };
  providerError?: string;
  eventId?: number;
}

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
    console.error(`[CardLifecycle] FAILED to record lifecycle event for ${row.cardId}:`, e?.message);
    return undefined;
  }
}

function nextRetryAt(attempts: number): Date {
  const minutes = RETRY_BACKOFF_MINUTES[Math.min(attempts, RETRY_BACKOFF_MINUTES.length - 1)];
  return new Date(Date.now() + minutes * 60 * 1000);
}

export async function transition(req: TransitionRequest): Promise<TransitionResult> {
  const { cardId, action, actorType, actorId } = req;

  const [card] = await db.select().from(virtualCards).where(eq(virtualCards.cardId, cardId));
  if (!card) throw new CardLifecycleError("CARD_NOT_FOUND", "Card not found", 404);

  const previousStatus = card.status;
  const target = SETTLED_FOR[action];
  const pending = PENDING_FOR[action];

  if (previousStatus === target && card.syncStatus === "CONFIRMED") {
    return { ok: true, status: target, syncStatus: "CONFIRMED", alreadySettled: true };
  }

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

  const providerBacked = isProviderBackedCard(cardId);
  let providerOutcome: "SUCCESS" | "ACCEPTED" | "FAILED" | "SKIPPED" | "UNKNOWN" = "SKIPPED";
  let providerResponse: string | null = null;
  let providerError: string | undefined;

  if (providerBacked) {
    try {
      const cardCurrency = (card.currency === "NGN" ? "NGN" : "USD") as "USD" | "NGN";
      const issuedBy = (card as { provider?: string | null }).provider ?? null;
      const result =
        action === "FREEZE" ? await cardAdapter.freezeCard(cardId, cardCurrency, issuedBy)
        : action === "UNFREEZE" ? await cardAdapter.unfreezeCard(cardId, cardCurrency, issuedBy)
        : await cardAdapter.terminateCard(cardId, cardCurrency, issuedBy);
      const acceptedOnly =
        result !== null &&
        typeof result === "object" &&
        (result as { confirmed?: boolean }).confirmed === false;
      providerOutcome = acceptedOnly ? "ACCEPTED" : "SUCCESS";
      providerResponse = truncate(result ?? { ok: true });
    } catch (e: any) {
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

  const settled = providerOutcome === "SUCCESS" || providerOutcome === "SKIPPED";
  const syncStatus: CardSyncStatus = settled
    ? "CONFIRMED"
    : providerOutcome === "UNKNOWN"
      ? "UNKNOWN"
      :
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
        ...(action === "UNFREEZE" ? { freezeReason: null, frozenBy: null, frozenAt: null } : {}),
        updatedAt: new Date(),
      })
      .where(eq(virtualCards.cardId, cardId));
  } else {
    const attempts = (card.syncAttempts ?? 0) + 1;
    await db
      .update(virtualCards)
      .set({
        syncStatus,
        syncAttempts: attempts,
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

export interface ReconcileOutcome {
  cardId: string;
  result: string;
  localStatus: string;
  providerStatus?: string | null;
}

export async function reconcileCard(cardId: string): Promise<ReconcileOutcome> {
  const [card] = await db.select().from(virtualCards).where(eq(virtualCards.cardId, cardId));
  if (!card) throw new CardLifecycleError("CARD_NOT_FOUND", "Card not found", 404);

  if (!isProviderBackedCard(cardId)) {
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

  await db.update(virtualCards)
    .set({
      syncStatus: "CONFIRMED",
      providerStatus: String(reportedRaw).slice(0, 64),
      statusSyncedAt: new Date(),
    })
    .where(eq(virtualCards.cardId, cardId));
  return { cardId, result: "settled", localStatus: card.status, providerStatus: reportedRaw };
}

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

export async function cardHistory(cardId: string, limit = 100) {
  return db
    .select()
    .from(cardLifecycleEvents)
    .where(eq(cardLifecycleEvents.cardId, cardId))
    .orderBy(desc(cardLifecycleEvents.createdAt))
    .limit(limit);
}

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
      console.error(`[CardLifecycle] freezeAll: ${c.cardId} failed:`, e?.message);
    }
  }
  return results;
}
