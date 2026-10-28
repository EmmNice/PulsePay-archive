import { and, desc, eq, inArray, or, sql } from "drizzle-orm";
import {
  bankTransfers,
  cardTransactions,
  cardWithdrawals,
  idempotencyKeys,
  inboundCreditQuarantine,
  platformRevenue,
  transactions,
  users,
  virtualAccounts,
  wallets,
  webhookLogs,
  webhookQueue,
} from "@workspace/db";
import { BILL_PROVIDER_COST_TYPE } from "../billProviderCost.js";
import {
  reconciliationExceptions,
  type ReconciliationException,
} from "../bills/reconciliationExceptions.js";
import { db } from "../db";
import {
  attributeLedgerRow,
  cardIssuerFor,
  CARD_LEDGER_TYPES as CARD_ATTRIBUTION_TYPES,
} from "./attributeLedger.js";
import { type RailAttribution, type ReferenceOrigin } from "./providerAttribution.js";

export function normaliseEventRef(eventRef: string | null | undefined): string | null {
  if (!eventRef) return null;
  const released = /^released:\d+:(.+)$/.exec(eventRef);
  if (released) return released[1];
  if (eventRef.startsWith("receipt_")) return eventRef.slice("receipt_".length);
  return eventRef;
}

export function isAuthenticatedPsbReversalEvidence(input: {
  provider?: string | null;
  eventType?: string | null;
  status?: string | null;
}): boolean {
  return (
    String(input.provider ?? "").trim().toLowerCase() === "psb" &&
    String(input.eventType ?? "").trim().toLowerCase() === "reversal" &&
    String(input.status ?? "").trim().toLowerCase() === "processed"
  );
}

export function correlationKeys(input: {
  gatewayReference: string | null;
  bankTransferId?: number | null;
}): string[] {
  const keys = new Set<string>();
  if (input.gatewayReference) keys.add(input.gatewayReference);
  if (input.bankTransferId) keys.add(`PP-XFER-${input.bankTransferId}`);
  return [...keys];
}

export interface TraceTimelineStep {
  stage: string;
  label: string;
  at: string | null;
  state: string;
  detail?: string;
}

export function buildTimeline(input: {
  createdAt: Date | string | null;
  ledgerStatus: string | null;
  direction: string | null;
  gatewayReference: string | null;
  transferStatus?: string | null;
  transferCreatedAt?: Date | string | null;
  webhookAt?: Date | string | null;
  webhookStatus?: string | null;
  providerEvidenceAt?: Date | string | null;
  settledAt?: Date | string | null;
}): TraceTimelineStep[] {
  const iso = (v: Date | string | null | undefined) =>
    v ? (v instanceof Date ? v.toISOString() : String(v)) : null;

  const steps: TraceTimelineStep[] = [];

  steps.push({
    stage: "initiated",
    label: "User initiated",
    at: iso(input.createdAt),
    state: input.createdAt ? "done" : "unknown",
  });

  steps.push({
    stage: "ledger",
    label: input.direction === "CREDIT" ? "Local ledger credited" : "Local ledger debited",
    at: iso(input.createdAt),
    state: "done",
    detail: `Internal status: ${input.ledgerStatus ?? "unknown"}`,
  });

  const providerDispatchConfirmed = !!input.providerEvidenceAt;
  steps.push({
    stage: "provider_called",
    label: "9PSB dispatch evidence",
    at: providerDispatchConfirmed ? iso(input.providerEvidenceAt) : null,
    state: providerDispatchConfirmed ? "done" : "unknown",
    detail: input.gatewayReference
      ? providerDispatchConfirmed
        ? `Authenticated, processed 9PSB reversal matched PulsePay correlation ${input.gatewayReference}`
        : `PulsePay correlation prepared for 9PSB: ${input.gatewayReference}. A stored reference alone does not prove dispatch; an unauthenticated receipt does not prove it either.`
      : "No 9PSB correlation recorded — either never dispatched, or the response was lost",
  });

  steps.push({
    stage: "webhook",
    label: "Webhook received",
    at: iso(input.webhookAt),
    state: input.webhookAt ? (input.webhookStatus === "failed" ? "failed" : "done") : "pending",
    detail: input.webhookAt
      ? `Receipt status: ${input.webhookStatus ?? "unknown"}`
      : "No inbound confirmation recorded for this reference",
  });

  const settled = ["completed", "failed", "refunded"].includes(
    String(input.ledgerStatus ?? "").toLowerCase(),
  );
  steps.push({
    stage: "settled",
    label: "Final status settlement",
    at: settled ? iso(input.settledAt ?? input.createdAt) : null,
    state: settled ? (input.ledgerStatus === "completed" ? "done" : "failed") : "pending",
    detail: settled ? `Settled as ${input.ledgerStatus}` : "Not yet settled",
  });

  return steps;
}

export interface BillReconciliationTrace {
  provider: string | null;
  providerReference: string | null;
  providerStatus: string | null;
  pulsepayStatus: string;
  meterToken: string | null;
  meterTokenAt: string | null;
  reconciliationStatus: string | null;
  reconciliationNote: string | null;
  lastRequeryAt: string | null;
  requeryAttempts: number;
  customerDebit: {
    amount: string;
    availableBalanceBefore: string | null;
    availableBalanceAfter: string | null;
  };
  providerCost: {
    totalCharged: string | null;
    netMargin: string | null;
    recordedAt: string | null;
    description: string | null;
  } | null;
  providerCostNote: string;
  refundLeg: {
    transactionId: number;
    amount: string;
    status: string;
    reference: string | null;
    createdAt: string | null;
  } | null;
  exceptions: ReconciliationException[];
}

export interface TransactionTrace {
  ledger: Record<string, unknown>;
  counterparties: { fromWallet: unknown; toWallet: unknown };
  /**
   * The customer who owns the wallet this ledger row moved, or null.
   *
   * Sent explicitly so the console does not have to infer it from whichever side of a transfer happens
   * to be populated. An adjustment raised against the wrong side would be a correction applied to the
   * wrong person, which is the one mistake this screen must not make easy.
   */
  ownerUserId: string | null;
  idempotency: unknown[];
  providerAttribution: {
    row: RailAttribution;
    reference: ReferenceOrigin;
    conflict: string | null;
  };
  transfer: Record<string, unknown> | null;
  cardLeg: { withdrawal: unknown; cardTransaction: unknown } | null;
  billReconciliation: BillReconciliationTrace | null;
  webhooks: unknown[];
  queue: unknown[];
  cardWebhookEvents: unknown[];
  quarantine: unknown[];
  timeline: TraceTimelineStep[];
  availableActions: Array<{ action: string; endpoint: string; method: string; note: string }>;
  evidenceGaps: Array<{ field: string; reason: string }>;
}

export function describeEvidenceGaps(input: {
  hasCardLeg: boolean;
  walletWebhookCount: number;
}): Array<{ field: string; reason: string }> {
  const gaps: Array<{ field: string; reason: string }> = [];

  if (!input.hasCardLeg) {
    gaps.push({
      field: "Raw provider webhook JSON",
      reason:
        "Not captured/stored for bank or wallet events, by design. webhook_logs has no payload " +
        "column, and the replay queue keeps only { ref, kind, amount, accountNumber } with headers " +
        "redacted, because an inbound credit body contains a third party's name and account number " +
        "that PulsePay has no reason to retain. The receipt itself — reference, event type, status " +
        "and timestamp — IS recorded and is shown above. Card events do carry a full raw payload.",
    });
  }

  gaps.push({
    field: "Provider HTTP status codes",
    reason:
      "Not captured/stored per transaction. Upstream failures go to an in-memory, bounded, " +
      "digit-scrubbed buffer (GET /api/admin/diag/provider-errors) that is not linked to a " +
      "transaction and does not survive a restart. Nothing here is reconstructed or inferred — " +
      "use the transfer's own status and the requery outcome, which are recorded.",
  });

  gaps.push({
    field: "9PSB NIP session ID",
    reason:
      "Not a separate column, because it is not a separate value. On an inbound credit, 9PSB's " +
      "`nipsessionid` IS the provider reference PulsePay stores (PsbInboundWebhook maps it straight " +
      "to providerRef) — so the reference shown above already is the session ID, under its own name. " +
      "Outbound payouts are correlated by PulsePay's own reference; 9PSB returns no session ID we " +
      "persist, so none is shown rather than one being invented.",
  });

  if (input.walletWebhookCount === 0) {
    gaps.push({
      field: "Inbound confirmation",
      reason:
        "No webhook receipt matched this transaction's references. That is a genuine absence rather " +
        "than a storage gap — the prefixed `receipt_` and `released:<ts>:` forms were both searched, " +
        "so if a delivery had been recorded it would appear above.",
    });
  }

  return gaps;
}

const BILL_TYPES = new Set(["airtime", "data", "electricity", "cable"]);

export function isBillTransaction(type: string | null | undefined): boolean {
  return BILL_TYPES.has(String(type ?? "").toLowerCase());
}

async function buildBillReconciliation(
  ledger: typeof transactions.$inferSelect,
): Promise<BillReconciliationTrace | null> {
  if (!isBillTransaction(ledger.type)) return null;

  const costRows = await db
    .select({
      wholesaleCost: platformRevenue.wholesaleCost,
      netMargin: platformRevenue.netMargin,
      createdAt: platformRevenue.createdAt,
      description: platformRevenue.description,
    })
    .from(platformRevenue)
    .where(
      and(
        eq(platformRevenue.type, BILL_PROVIDER_COST_TYPE),
        eq(platformRevenue.referenceId, String(ledger.id)),
      ),
    )
    .orderBy(desc(platformRevenue.id))
    .limit(5)
    .catch(() => []);

  const refundRows = await db
    .select({
      id: transactions.id,
      amount: transactions.amount,
      status: transactions.status,
      gatewayTransactionReference: transactions.gatewayTransactionReference,
      createdAt: transactions.createdAt,
    })
    .from(transactions)
    .where(eq(transactions.gatewayTransactionReference, `REFUND-${ledger.id}`))
    .limit(1)
    .catch(() => []);

  const exceptions = await reconciliationExceptions(50, ledger.id).catch(() => []);

  const cost = costRows[0];
  const refund = refundRows[0];

  return {
    provider: ledger.billProvider ?? null,
    providerReference: ledger.gatewayTransactionReference ?? null,
    providerStatus: ledger.providerStatus ?? null,
    pulsepayStatus: ledger.status,
    meterToken: ledger.meterToken ?? null,
    meterTokenAt: ledger.meterTokenAt ? new Date(ledger.meterTokenAt).toISOString() : null,
    reconciliationStatus: ledger.reconciliationStatus ?? null,
    reconciliationNote: ledger.reconciliationNote ?? null,
    lastRequeryAt: ledger.lastRequeryAt ? new Date(ledger.lastRequeryAt).toISOString() : null,
    requeryAttempts: Number(ledger.requeryAttempts ?? 0),
    customerDebit: {
      amount: String(ledger.amount),
      availableBalanceBefore: ledger.availableBalanceBefore ?? null,
      availableBalanceAfter: ledger.availableBalanceAfter ?? null,
    },
    providerCost: cost
      ? {
          totalCharged: cost.wholesaleCost ?? null,
          netMargin: cost.netMargin ?? null,
          recordedAt: cost.createdAt ? new Date(cost.createdAt).toISOString() : null,
          description: cost.description ?? null,
        }
      : null,
    providerCostNote: cost
      ? "The provider's own figure for this vend, not an estimate."
      : ledger.billProvider === "psb"
        ? "9PSB VAS does not report what a vend cost, so no wholesale figure exists for any 9PSB " +
          "bill. An empty cost here means the provider never told us — NOT that our float was " +
          "untouched. Confirm the charge on the 9PSB statement before concluding nothing was spent."
        : "No provider cost was recorded. For a vend through the retired VTpass integration that normally means the vend never " +
          "reached a delivered state, since the cost is written from the delivery reply. Treat it " +
          "as unknown rather than as zero.",
    refundLeg: refund
      ? {
          transactionId: refund.id,
          amount: String(refund.amount),
          status: refund.status,
          reference: refund.gatewayTransactionReference ?? null,
          createdAt: refund.createdAt ? new Date(refund.createdAt).toISOString() : null,
        }
      : null,
    exceptions,
  };
}

const CARD_LEDGER_TYPES = new Set(["card_funding", "card_withdrawal", "card_creation_fee"]);

export async function traceTransaction(txId: number): Promise<TransactionTrace | null> {
  const [ledger] = await db.select().from(transactions).where(eq(transactions.id, txId));
  if (!ledger) return null;

  let gatewayReference = ledger.gatewayTransactionReference ?? null;
  let cardIssuer: string | null | undefined;

  const walletIds = [ledger.fromWalletId, ledger.toWalletId].filter(
    (v): v is number => typeof v === "number",
  );
  const walletRows = walletIds.length
    ? await db
        .select({
          id: wallets.id,
          userId: wallets.userId,
          balance: wallets.balance,
          email: users.email,
          firstName: users.firstName,
          lastName: users.lastName,
        })
        .from(wallets)
        .leftJoin(users, eq(users.id, wallets.userId))
        .where(inArray(wallets.id, walletIds))
    : [];
  const walletById = new Map(walletRows.map((w) => [w.id, w]));

  const ledgerOwnerId =
    ((walletById.get(ledger.fromWalletId ?? -1) ?? walletById.get(ledger.toWalletId ?? -1)) as
      | { userId?: string | null }
      | undefined)?.userId ?? null;

  if (CARD_ATTRIBUTION_TYPES.has(String(ledger.type ?? "").toLowerCase())) {
    const card = await cardIssuerFor(ledgerOwnerId, ledger.createdAt ?? null);
    cardIssuer = card.provider;
    if (!gatewayReference) gatewayReference = card.reference;
  }

  let transfer: any = null;
  if (gatewayReference) {
    [transfer] = await db
      .select()
      .from(bankTransfers)
      .where(eq(bankTransfers.gatewayReference, gatewayReference))
      .limit(1);
  }
  if (!transfer && gatewayReference) {
    const internalTransferMatch = /^PP-XFER-(\d+)$/.exec(gatewayReference);
    if (internalTransferMatch?.[1]) {
      [transfer] = await db
        .select()
        .from(bankTransfers)
        .where(eq(bankTransfers.id, Number(internalTransferMatch[1])))
        .limit(1);
      if (transfer) transfer = { ...transfer, matchedBy: "internal ledger join (exact)" };
    }
  }
  if (!transfer && ledger.fromWalletId) {
    const candidates = await db
      .select()
      .from(bankTransfers)
      .where(and(eq(bankTransfers.walletId, ledger.fromWalletId), eq(bankTransfers.amount, ledger.amount)))
      .orderBy(desc(bankTransfers.createdAt))
      .limit(1);
    if (candidates.length) transfer = { ...candidates[0], matchedBy: "wallet+amount (probable)" };
  }

  const keys = correlationKeys({
    gatewayReference: transfer?.gatewayReference ?? gatewayReference,
    bankTransferId: transfer?.id ?? null,
  });

  let cardLeg: TransactionTrace["cardLeg"] = null;
  const [withdrawal] = await db
    .select()
    .from(cardWithdrawals)
    .where(eq(cardWithdrawals.walletTransactionId, ledger.id))
    .limit(1);
  if (withdrawal) {
    const [cardTx] = withdrawal.cardTransactionId
      ? await db
          .select()
          .from(cardTransactions)
          .where(eq(cardTransactions.id, withdrawal.cardTransactionId))
          .limit(1)
      : [];
    cardLeg = { withdrawal, cardTransaction: cardTx ?? null };
  }

  const refCandidates = keys.flatMap((k) => [k, `receipt_${k}`]);
  const webhooks = keys.length
    ? await db
        .select()
        .from(webhookLogs)
        .where(
          or(
            inArray(webhookLogs.eventRef, refCandidates),
            ...keys.map((k) => sql`${webhookLogs.eventRef} LIKE ${"released:%:" + k}`),
          ),
        )
        .orderBy(desc(webhookLogs.id))
        .limit(50)
    : [];

  const queue = keys.length
    ? await db
        .select()
        .from(webhookQueue)
        .where(or(...keys.map((k) => sql`${webhookQueue.payload} LIKE ${"%" + k + "%"}`)))
        .orderBy(desc(webhookQueue.id))
        .limit(20)
    : [];

  let cardWebhookEvents: unknown[] = [];
  const cardId = (cardLeg?.withdrawal as any)?.cardId ?? null;
  if (cardId || keys.length) {
    const matchers = [
      ...(cardId ? [sql`card_id = ${String(cardId)}`] : []),
      ...(keys.length ? [sql`event_key IN (${sql.join(keys.map((k) => sql`${k}`), sql`, `)})`] : []),
    ];
    try {
      const result = await db.execute(sql`
        SELECT id, event_key, event_type, card_id, provider, process_status, process_error,
               signature_verified, raw_payload, received_at, processed_at
          FROM card_webhook_events
         WHERE ${sql.join(matchers, sql` OR `)}
         ORDER BY id DESC
         LIMIT 20
      `);
      cardWebhookEvents = Array.isArray(result) ? result : ((result as any)?.rows ?? []);
    } catch (err) {
      console.error(`[Trace] card_webhook_events unavailable: ${String(err)}`);
    }
  }

  const quarantine = keys.length
    ? await db
        .select()
        .from(inboundCreditQuarantine)
        .where(inArray(inboundCreditQuarantine.providerRef, keys))
        .limit(10)
    : [];

  const ownerUserId =
    walletById.get(ledger.fromWalletId ?? -1)?.userId ??
    walletById.get(ledger.toWalletId ?? -1)?.userId ??
    null;
  const idempotency = ownerUserId
    ? await db
        .select({
          id: idempotencyKeys.id,
          scope: idempotencyKeys.scope,
          requestKey: idempotencyKeys.requestKey,
          state: idempotencyKeys.state,
          responseStatus: idempotencyKeys.responseStatus,
          createdAt: idempotencyKeys.createdAt,
          settledAt: idempotencyKeys.settledAt,
        })
        .from(idempotencyKeys)
        .where(
          and(
            eq(idempotencyKeys.userId, ownerUserId),
            or(
              sql`${idempotencyKeys.responseBody} LIKE ${"%" + String(ledger.id) + "%"}`,
              sql`${idempotencyKeys.responseBody} LIKE ${"%" + String(ledger.walletTransactionReference) + "%"}`,
            ),
          ),
        )
        .orderBy(desc(idempotencyKeys.id))
        .limit(5)
    : [];

  const billReconciliation = await buildBillReconciliation(ledger);

  const firstWebhook = webhooks[0] as any;
  const providerEvidence = webhooks.find((row: any) =>
    isAuthenticatedPsbReversalEvidence({
      provider: row.provider,
      eventType: row.eventType,
      status: row.status,
    }),
  ) as any;

  const providerAttribution = await attributeLedgerRow(ledger, {
    knownOwnerId: ledgerOwnerId,
    knownGatewayReference: gatewayReference,
    ...(CARD_ATTRIBUTION_TYPES.has(String(ledger.type ?? "").toLowerCase())
      ? { knownCardProvider: cardIssuer ?? null }
      : {}),
  });

  return {
    ledger: {
      ...ledger,
      createdAtUtc: ledger.createdAt ? new Date(ledger.createdAt).toISOString() : null,
      createdAtWat: ledger.createdAt
        ? new Date(ledger.createdAt).toLocaleString("en-NG", { timeZone: "Africa/Lagos" })
        : null,
    },
    counterparties: {
      fromWallet: walletById.get(ledger.fromWalletId ?? -1) ?? null,
      toWallet: walletById.get(ledger.toWalletId ?? -1) ?? null,
    },
    ownerUserId,
    idempotency,
    providerAttribution,
    transfer: transfer ?? null,
    cardLeg,
    billReconciliation,
    webhooks: webhooks.map((w: any) => ({ ...w, normalisedRef: normaliseEventRef(w.eventRef) })),
    queue,
    cardWebhookEvents,
    quarantine,
    timeline: buildTimeline({
      createdAt: ledger.createdAt,
      ledgerStatus: ledger.status,
      direction: ledger.direction,
      gatewayReference: transfer?.gatewayReference ?? gatewayReference,
      transferStatus: transfer?.status ?? null,
      transferCreatedAt: transfer?.createdAt ?? null,
      webhookAt: firstWebhook?.processedAt ?? null,
      webhookStatus: firstWebhook?.status ?? null,
      providerEvidenceAt: providerEvidence?.processedAt ?? null,
      settledAt: (cardLeg?.withdrawal as any)?.confirmedAt ?? transfer?.refundActionedAt ?? null,
    }),
    evidenceGaps: describeEvidenceGaps({
      hasCardLeg: !!cardLeg,
      walletWebhookCount: webhooks.length,
    }),
    availableActions: [
      ...(transfer?.status === "pending"
        ? [{
            action: "requery_provider",
            endpoint: `/api/admin/transfers/${transfer.id}/requery`,
            method: "POST",
            note: "Reads the provider, then feeds the outcome to the existing transfer state machine. Never credits a wallet.",
          }]
        : []),
      ...(transfer?.refundStatus === "REQUESTED"
        ? [{
            action: "approve_refund",
            endpoint: `/api/admin/transfers/${transfer.id}/approve-refund`,
            method: "POST",
            note: "The single authoritative path that returns a failed transfer's money.",
          }]
        : []),
      ...(ownerUserId
        ? [{
            action: "force_reconcile",
            endpoint: `/api/admin/balance-adjustments`,
            method: "POST",
            note:
              "Raises a balance adjustment for approval. A different Finance or Super Admin must " +
              "approve it before the customer's balance moves.",
          }]
        : []),
      {
        action: "export_audit",
        endpoint: `/api/admin/transactions/${ledger.id}/trace.csv`,
        method: "GET",
        note: "Downloadable record of this trace for a bank dispute.",
      },
    ],
  };
}

export function traceToCsv(trace: TransactionTrace): string {
  const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const lines: string[] = [];

  lines.push(esc("SECTION") + "," + esc("FIELD") + "," + esc("VALUE"));
  const push = (section: string, obj: unknown) => {
    if (!obj || typeof obj !== "object") return;
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      lines.push([esc(section), esc(k), esc(typeof v === "object" ? JSON.stringify(v) : v)].join(","));
    }
  };

  push("ledger", trace.ledger);
  push("from_wallet", trace.counterparties.fromWallet);
  push("to_wallet", trace.counterparties.toWallet);
  push("transfer", trace.transfer);
  if (trace.billReconciliation) {
    const b = trace.billReconciliation;
    push("bill", {
      provider: b.provider,
      providerReference: b.providerReference,
      providerStatus: b.providerStatus,
      pulsepayStatus: b.pulsepayStatus,
      reconciliationStatus: b.reconciliationStatus,
      reconciliationNote: b.reconciliationNote,
      lastRequeryAt: b.lastRequeryAt,
      requeryAttempts: b.requeryAttempts,
      providerCostNote: b.providerCostNote,
      meterToken: b.meterToken,
      meterTokenAt: b.meterTokenAt,
    });
    push("bill_customer_debit", b.customerDebit);
    push("bill_provider_cost", b.providerCost);
    push("bill_refund", b.refundLeg);
    b.exceptions.forEach((e, i) =>
      lines.push([esc(`bill_exception_${i + 1}`), esc(e.kind), esc(e.detail)].join(",")),
    );
  }
  push("card_withdrawal", trace.cardLeg?.withdrawal);
  push("card_transaction", trace.cardLeg?.cardTransaction);
  trace.webhooks.forEach((w, i) => push(`webhook_${i + 1}`, w));
  trace.cardWebhookEvents.forEach((e, i) => push(`card_webhook_${i + 1}`, e));
  trace.quarantine.forEach((q, i) => push(`quarantine_${i + 1}`, q));
  trace.idempotency.forEach((k, i) => push(`idempotency_${i + 1}`, k));
  trace.timeline.forEach((s, i) =>
    lines.push([esc(`timeline_${i + 1}`), esc(s.stage), esc(`${s.state} @ ${s.at ?? "—"} — ${s.label}`)].join(",")),
  );

  trace.evidenceGaps.forEach((g) =>
    lines.push([esc("not_captured"), esc(g.field), esc(g.reason)].join(",")),
  );

  return lines.join("\n");
}
