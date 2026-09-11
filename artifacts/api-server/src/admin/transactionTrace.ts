/**
 * Forensic trace for one ledger row.
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS EXISTS
 *
 * Customers deal with PulsePay, not with 9PSB or the card issuer. So when somebody disputes a
 * transaction, the answer has to be assembled here — and until now that meant an engineer with
 * a psql prompt joining six tables by hand, from memory, under time pressure. The correlation
 * keys are not obvious and two of them need string surgery (see `webhook_logs` below), which is
 * exactly the kind of thing that gets done differently each time.
 *
 * ── THIS MODULE IS READ-ONLY, AND THAT IS ENFORCED, NOT ASSERTED ─────────────
 *
 * It contains no INSERT, no UPDATE and no call into `storage.creditWallet`,
 * `storage.debitWallet`, `updateBankTransferStatus`, `flagTransferForRefund`,
 * `approveTransferRefund` or `confirmWithdrawal`. A test greps this file for exactly those
 * names, because a trace view is the most tempting place in the codebase to add a "just fix it
 * while I'm here" button — and a second path that can settle a transaction is how the same
 * money moves twice.
 *
 * The admin ACTIONS the trace page offers are all existing endpoints:
 *
 *   Requery provider  → POST /api/admin/transfers/:id/requery
 *                       Reads the provider, then feeds the outcome to
 *                       `updateBankTransferStatus` / `flagTransferForRefund`. It never credits.
 *   Force reconcile   → PATCH /api/admin/users/:userId/balance
 *                       Already dual-controlled (USER_BALANCE_ADJUST), already audited, already
 *                       cap-checked inside its locked UPDATE.
 *   Approve refund    → POST /api/admin/transfers/:id/approve-refund
 *                       The single authoritative path that returns a failed transfer's money.
 *
 * Nothing here duplicates any of them.
 *
 * ── WHY THE TRACE DOES NOT CALL THE PROVIDER ─────────────────────────────────
 *
 * It renders stored evidence only. Probing 9PSB on every page load would make opening a
 * customer's record a rate-limited network call, and it would mean a read view could change what
 * it is describing — a requery response can move a transfer to `completed`. Live status is a
 * button the admin presses deliberately, and it goes through the route that owns that transition.
 */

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
// The constant rather than the string literal, so renaming the revenue type cannot silently empty
// the provider-cost panel while every test still passes.
import { BILL_PROVIDER_COST_TYPE } from "../billProviderCost.js";
import {
  reconciliationExceptions,
  type ReconciliationException,
} from "../bills/reconciliationExceptions.js";
// Bare specifier, matching the majority of `src/**` and — more importantly — matching the
// `vi.mock("../../db")` the PGlite integration test uses to swap the handle.
import { db } from "../db";
import {
  attributeRail,
  attributionConflict,
  describeReference,
  type RailAttribution,
  type ReferenceOrigin,
} from "./providerAttribution.js";

// ── Provider reference correlation ───────────────────────────────────────────

/**
 * Strip the prefixes `webhook_logs.event_ref` can carry.
 *
 * Two shapes exist and neither equals a transaction's `gateway_transaction_reference`:
 *
 *   `receipt_<ref>`            — written before the payload is understood, so a delivery is
 *                                recorded even if parsing then fails.
 *   `released:<epochMs>:<ref>` — a DELIBERATE mutex release. On a failure path the ref is
 *                                renamed out of the way so the provider's retry is not answered
 *                                "duplicate, success" and the money silently dropped.
 *
 * A trace that matched on the raw column would therefore find nothing for exactly the
 * transactions most likely to be disputed — the ones that failed. This is the string surgery
 * that made the manual version unreliable.
 */
export function normaliseEventRef(eventRef: string | null | undefined): string | null {
  if (!eventRef) return null;
  const released = /^released:\d+:(.+)$/.exec(eventRef);
  if (released) return released[1];
  if (eventRef.startsWith("receipt_")) return eventRef.slice("receipt_".length);
  return eventRef;
}

/** Every provider reference worth searching for, given a ledger row and its transfer. */
export function correlationKeys(input: {
  gatewayReference: string | null;
  bankTransferId?: number | null;
}): string[] {
  const keys = new Set<string>();
  if (input.gatewayReference) keys.add(input.gatewayReference);
  /*
   * The deterministic fallback the transfer path uses when the provider returned no reference.
   * Without it, a transfer that never got a provider ref has no correlation key at all — and
   * "the provider never acknowledged it" is precisely the case a dispute is about.
   */
  if (input.bankTransferId) keys.add(`PP-XFER-${input.bankTransferId}`);
  return [...keys];
}

// ── The trace ────────────────────────────────────────────────────────────────

export interface TraceTimelineStep {
  /** `initiated` | `ledger` | `provider_called` | `webhook` | `settled` */
  stage: string;
  label: string;
  at: string | null;
  /** `done` | `pending` | `failed` | `unknown` */
  state: string;
  detail?: string;
}

/**
 * Build the lifecycle timeline.
 *
 * Pure, so the ordering and the "unknown vs pending" judgement can be asserted without a
 * database. That distinction is the point of the timeline: an admin looking at a stuck payment
 * needs to know whether the provider was never called, was called and never answered, or
 * answered and we failed to record it — and those three look identical in a status column.
 */
export function buildTimeline(input: {
  createdAt: Date | string | null;
  ledgerStatus: string | null;
  direction: string | null;
  gatewayReference: string | null;
  transferStatus?: string | null;
  transferCreatedAt?: Date | string | null;
  webhookAt?: Date | string | null;
  webhookStatus?: string | null;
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

  /*
   * The ledger row EXISTS, so the debit or credit was written. Stated as a fact rather than
   * inferred from status: a `pending` ledger row still means we recorded the intent, and
   * conflating "we have not settled" with "we never wrote it down" is the error that sends an
   * investigator looking in the wrong place.
   */
  steps.push({
    stage: "ledger",
    label: input.direction === "CREDIT" ? "Local ledger credited" : "Local ledger debited",
    at: iso(input.createdAt),
    state: "done",
    detail: `Internal status: ${input.ledgerStatus ?? "unknown"}`,
  });

  const providerCalled = !!input.gatewayReference || !!input.transferStatus;
  steps.push({
    stage: "provider_called",
    label: "Provider API called",
    at: iso(input.transferCreatedAt ?? input.createdAt),
    state: providerCalled ? "done" : "unknown",
    detail: input.gatewayReference
      ? `Provider reference ${input.gatewayReference}`
      : /*
         * No reference is genuinely ambiguous and is labelled as such. It means either the call
         * was never made, or it was made and the response was lost — and an admin adjustment
         * legitimately has no provider leg at all. Guessing "not called" here would invite a
         * refund for money that may already be in flight.
         */
        "No provider reference recorded — either never dispatched, or the response was lost",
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

/**
 * The bill leg: what we charged, what the provider charged us, and whether the two agree.
 * ─────────────────────────────────────────────────────────────────────────────
 * Present only for `airtime | data | electricity | cable`. Null for everything else, rather than a
 * shell of empty fields — a populated-looking panel of dashes on a transfer would suggest a bill
 * whose provider details are missing, which is a different and much more alarming claim.
 *
 * This section exists because a bill dispute asks a question no other panel could answer: the
 * customer's debit and the provider's charge are recorded in two different tables, by two different
 * code paths, and until now nobody could see them side by side. Every disagreement worth having is
 * between those two numbers.
 */
export interface BillReconciliationTrace {
  provider: string | null;
  providerReference: string | null;
  /** The provider's own last word, verbatim. Not our reading of it. */
  providerStatus: string | null;
  /** Our reading of it, which is the thing the customer is shown. */
  pulsepayStatus: string;
  /**
   * The prepaid electricity token, and when it arrived.
   *
   * On the trace because "did the customer actually receive what they paid for" is the first question
   * in an electricity dispute, and for a vend settled asynchronously the ledger status does not answer
   * it — a row can be `completed` with no token, which is a customer debited for nothing they can use.
   */
  meterToken: string | null;
  meterTokenAt: string | null;
  reconciliationStatus: string | null;
  reconciliationNote: string | null;
  lastRequeryAt: string | null;
  requeryAttempts: number;
  /** What the customer paid, with the balances either side of the debit. */
  customerDebit: {
    amount: string;
    availableBalanceBefore: string | null;
    availableBalanceAfter: string | null;
  };
  /**
   * What the provider charged our float, from the provider's own figures.
   *
   * Null when no cost was recorded, which is NOT the same as free — see `providerCostNote`.
   */
  providerCost: {
    totalCharged: string | null;
    netMargin: string | null;
    recordedAt: string | null;
    description: string | null;
  } | null;
  /**
   * Why `providerCost` may be null, in words. Without this an operator reads an empty cost as "the
   * provider did not charge us", concludes our float is intact, and closes a real loss.
   */
  providerCostNote: string;
  /** The refund credit, if one was issued. Its own ledger row, found by the `REFUND-<id>` reference. */
  refundLeg: {
    transactionId: number;
    amount: string;
    status: string;
    reference: string | null;
    createdAt: string | null;
  } | null;
  /** Live output of the same detector the reconciliation queue uses. Never a second copy of it. */
  exceptions: ReconciliationException[];
}

export interface TransactionTrace {
  ledger: Record<string, unknown>;
  counterparties: { fromWallet: unknown; toWallet: unknown };
  idempotency: unknown[];
  /**
   * Which provider's systems hold this movement, how strongly that is established, and whether the
   * reference agrees.
   *
   * The console previously answered this nowhere. It rendered a field labelled "Provider reference"
   * with no provider name for every kind of row — the only provider-NAME field in the whole screen
   * reads `bill_provider`, which is NULL unless the row is a bill — while the tab was titled "9PSB
   * Integration" and the panel beside it printed "9PSB reference" on every row. So a card issuer's
   * reference read as a 9PSB one to the person deciding whether to refund it.
   *
   * See `providerAttribution.ts` for why this is derived rather than stored, and why `Unknown` is a
   * first-class answer instead of a default.
   */
  providerAttribution: {
    row: RailAttribution;
    reference: ReferenceOrigin;
    /** Set only when the row and its reference point at different providers. */
    conflict: string | null;
  };
  transfer: Record<string, unknown> | null;
  cardLeg: { withdrawal: unknown; cardTransaction: unknown } | null;
  /** The bill leg. Null for any transaction that is not a bill. */
  billReconciliation: BillReconciliationTrace | null;
  webhooks: unknown[];
  queue: unknown[];
  cardWebhookEvents: unknown[];
  quarantine: unknown[];
  timeline: TraceTimelineStep[];
  /** Actions the console may offer, and the EXISTING endpoint each one uses. */
  availableActions: Array<{ action: string; endpoint: string; method: string; note: string }>;
  /**
   * Evidence this platform does NOT hold, stated explicitly.
   *
   * The difference between "the provider never sent it" and "we never stored it" is the whole
   * argument in a dispute, and an empty panel says the first while meaning the second. An
   * investigator who reads a blank Raw Payload box as "no webhook arrived" will refund money
   * that was in fact delivered.
   */
  evidenceGaps: Array<{ field: string; reason: string }>;
}

/**
 * The gaps, derived from the row rather than hardcoded, so the trace only claims a gap it
 * actually has. Exported so a test can assert each one still describes the schema.
 */
export function describeEvidenceGaps(input: {
  hasCardLeg: boolean;
  walletWebhookCount: number;
}): Array<{ field: string; reason: string }> {
  const gaps: Array<{ field: string; reason: string }> = [];

  if (!input.hasCardLeg) {
    /*
     * There is genuinely no raw bank-webhook body in this database, and that stays true by decision
     * rather than by omission: `webhook_logs` stores only (provider, event_ref, event_type, status,
     * processed_at) — no payload column at all — and `webhook_queue.payload` is deliberately trimmed
     * to { ref, kind, amount, accountNumber } with headers redacted, because an inbound credit body
     * carries a third party's name and NUBAN. Storing it would mean retaining third-party PII
     * indefinitely for a row nothing reads. Only `card_webhook_events.raw_payload` holds a full body,
     * and that is a payload we are contractually entitled to keep.
     */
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

/** The four ledger types that are bills. Anything else has no provider vend to reconcile. */
const BILL_TYPES = new Set(["airtime", "data", "electricity", "cable"]);

/**
 * Is this row a bill? Exported so the frontend contract and the tests share one definition.
 */
export function isBillTransaction(type: string | null | undefined): boolean {
  return BILL_TYPES.has(String(type ?? "").toLowerCase());
}

/**
 * The provider side of a bill, assembled from the three places it is recorded.
 *
 * Read-only, like everything else in this module. It reads `platform_revenue` for the wholesale
 * figure, the ledger again for the refund credit, and the shared detector for disagreements.
 *
 * Each part is independently guarded. A trace is opened when something has already gone wrong, so
 * losing the whole page because one supporting query failed would take away the only tool available
 * at exactly the wrong moment. A missing part renders as absent, and `providerCostNote` says which
 * kind of absence it is.
 */
async function buildBillReconciliation(
  ledger: typeof transactions.$inferSelect,
): Promise<BillReconciliationTrace | null> {
  if (!isBillTransaction(ledger.type)) return null;

  /*
   * `billProviderCost.ts` books the real wholesale figure here, keyed by `reference_id` holding the
   * transaction id AS TEXT — hence the cast. There is no provider-cost table; this is it.
   */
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

  /*
   * The refund credit is a SEPARATE ledger row carrying the deterministic `REFUND-<id>` reference —
   * which is also the partial unique index that makes a refund exactly-once. So finding it is the
   * same lookup that guarantees there is only one.
   */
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

  /*
   * The SAME detector the reconciliation queue runs, scoped to this row. Not a reimplementation: a
   * trace that said "clean" for a row the queue was flagging would discredit both.
   */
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
        : "No provider cost was recorded. For a VTpass vend that normally means the vend never " +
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

/**
 * Wallet ledger types whose provider reference lives on `card_transactions`, not here.
 *
 * Named as a set rather than tested with `startsWith("card")` so adding a type is a decision:
 * `card_maintenance_fee` is charged from the card's own balance and has no wallet leg to trace,
 * and a prefix match would have quietly included it.
 */
const CARD_LEDGER_TYPES = new Set(["card_funding", "card_withdrawal", "card_creation_fee"]);

/**
 * The issuer's reference for a card operation, and the issuer that holds the card.
 *
 * There is no foreign key between `transactions` and `card_transactions` — the two were built
 * separately — so this correlates rather than joins. The window is deliberately tight (90
 * seconds either side) and the newest match wins, because the two rows are written inside the
 * same request: card funding inserts its wallet debit and its card credit moments apart.
 *
 * Returns null rather than guessing when nothing matches. "No reference" is an honest answer;
 * a reference borrowed from a different operation would be a wrong one presented as evidence.
 *
 * ## The scoping this docblock claimed and the query did not have
 *
 * It said "matched by user, direction and time". The SQL matched on **time alone** — no user, no
 * direction, no amount — so the newest card transaction anywhere on the platform within a
 * three-minute window won. On a quiet system that is almost always the right row, which is
 * precisely why it survived: it is wrong only under load, and only in a way that looks plausible.
 *
 * The failure mode is the worst one available on this screen. An operator investigating customer
 * A's card funding could be shown customer B's issuer reference, presented as evidence, on the page
 * whose purpose is deciding whether to refund. That is the "money mistake" this work exists to
 * prevent, and it was being manufactured by the tool meant to prevent it.
 *
 * `user_id` is now part of the match. It is on `card_transactions` and it is `NOT NULL`, so this
 * costs nothing and closes the cross-customer hole entirely. Time still does the work of picking
 * which of that customer's own card movements it was — two card operations by one customer inside
 * 90 seconds remain ambiguous, and that residual ambiguity is honest and narrow.
 *
 * ## And the issuer, which is why this returns a pair
 *
 * `virtual_cards.provider` is a STORED column, so joining to it turns card attribution from a
 * guess into something read from the database — the difference between `proven` and `declared` in
 * `providerAttribution.ts`. It is nullable, and `null` is returned as `null` rather than defaulted:
 * an empty provider column is a data gap the operator should be told about, not a blank to fill in
 * with the vendor we happen to use.
 */
async function cardProviderReferenceFor(ledger: {
  createdAt: Date | null;
  type: string | null;
  userId: string | null;
}): Promise<{ reference: string | null; provider: string | null }> {
  const NONE = { reference: null, provider: null };
  try {
    const at = ledger.createdAt ?? new Date();
    /*
     * Without a user id there is nothing to scope to, and an unscoped match is the bug above. A
     * ledger row always has one, so this is a guard rather than a branch anybody reaches.
     */
    if (!ledger.userId) return NONE;
    const rows = await db.execute(sql`
      SELECT ct.provider_ref, vc.provider
        FROM card_transactions ct
        LEFT JOIN virtual_cards vc ON vc.card_id = ct.card_id
       WHERE ct.provider_ref IS NOT NULL
         AND ct.user_id = ${ledger.userId}
         AND ct.created_at BETWEEN ${new Date(at.getTime() - 90_000)} AND ${new Date(at.getTime() + 90_000)}
       ORDER BY ct.created_at DESC
       LIMIT 1
    `);
    const list =
      (rows as unknown as {
        rows?: Array<{ provider_ref?: string | null; provider?: string | null }>;
      }).rows ?? [];
    const hit = list[0];
    if (!hit) return NONE;
    return { reference: hit.provider_ref ?? null, provider: hit.provider ?? null };
  } catch {
    /*
     * A trace is a read-only investigation aid. If the correlation query fails — a missing table
     * on a partially migrated database, say — the rest of the timeline is still worth showing,
     * and the step falls back to the honest "no reference recorded".
     */
    return NONE;
  }
}

/**
 * Assemble everything known about one transaction. Read-only.
 *
 * Returns null when the id does not exist, so the route can 404 rather than render an empty
 * shell that looks like "no evidence found" for a transaction that was never there.
 */
export async function traceTransaction(txId: number): Promise<TransactionTrace | null> {
  const [ledger] = await db.select().from(transactions).where(eq(transactions.id, txId));
  if (!ledger) return null;

  /*
   * ── A CARD OPERATION KEEPS ITS PROVIDER REFERENCE SOMEWHERE ELSE ────────────────────
   *
   * `transactions.gateway_transaction_reference` is where bank transfers and bill payments
   * record the provider's reference. Card funding and card withdrawal do not use it at all —
   * the issuer's reference lands on `card_transactions.provider_ref`, because a card operation
   * has its own ledger row with the FX snapshot and the issuer's verdict on it.
   *
   * Reading only the wallet column therefore reported EVERY card funding as
   * "No provider reference recorded — either never dispatched, or the response was lost".
   *
   * That is not a cosmetic gap. It was reported as money possibly lost, and the evidence said
   * otherwise:
   *
   *     transactions      131 → card_funding ₦1,000 completed, gateway ref NULL
   *     card_transactions  13 → CREDIT $0.70 SUCCESS, provider_ref "ref_hdiVHC7gZAXNBBrWVihF"
   *
   * Swerv was called, answered, and the card was funded. A trace screen that says a healthy
   * transaction may have lost money is worse than no trace screen, because it invites a refund
   * for money that is exactly where it should be.
   *
   * Looked up only for card types, and only when the wallet column is empty, so this cannot
   * mask a reference that genuinely belongs to the wallet leg.
   */
  let gatewayReference = ledger.gatewayTransactionReference ?? null;
  /*
   * `undefined` until looked up, and that is meaningful: `providerAttribution` distinguishes "the
   * card's provider column is empty" from "no card row was matched", because those are different
   * things to tell an operator and only one of them is a data gap to go and fix.
   *
   * Resolved AFTER the wallet owners are read, a few lines below, because the correlation is scoped
   * by customer and `transactions` has no `user_id` column — the owner comes off the wallet.
   */
  let cardIssuer: string | null | undefined;

  // ── Wallet owners, for both legs ────────────────────────────────────────────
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

  /*
   * ── THE CARD LEG'S REFERENCE AND ITS ISSUER ─────────────────────────────────
   *
   * Placed here rather than beside the ledger read because the correlation is scoped by CUSTOMER,
   * and `transactions` carries no `user_id` — the owner is reached through the wallet on the row.
   * That indirection is the reason the original query had no user scoping at all: the id simply was
   * not in scope at the point the lookup was written. It is now.
   *
   * Either wallet will do. A card funding debits the customer's wallet and a card withdrawal credits
   * it, so taking the first one present covers both directions without needing to branch on type.
   */
  const ledgerOwnerId =
    ((walletById.get(ledger.fromWalletId ?? -1) ?? walletById.get(ledger.toWalletId ?? -1)) as
      | { userId?: string | null }
      | undefined)?.userId ?? null;

  if (CARD_LEDGER_TYPES.has(String(ledger.type ?? "").toLowerCase())) {
    const card = await cardProviderReferenceFor({
      createdAt: ledger.createdAt,
      type: ledger.type,
      userId: ledgerOwnerId,
    });
    /*
     * The lookup runs for every card row rather than only when the wallet column is empty, because
     * it carries the ISSUER as well as the reference. Skipping it when a reference already exists
     * would have left exactly the rows that HAVE a reference as the ones whose provider could not be
     * named — the opposite of useful.
     *
     * The reference is still only adopted when the wallet column is empty, so this cannot mask a
     * reference that genuinely belongs to the wallet leg.
     */
    cardIssuer = card.provider;
    if (!gatewayReference) gatewayReference = card.reference;
  }

  // ── The outbound transfer leg, if this is one ───────────────────────────────
  let transfer: any = null;
  if (gatewayReference) {
    [transfer] = await db
      .select()
      .from(bankTransfers)
      .where(eq(bankTransfers.gatewayReference, gatewayReference))
      .limit(1);
  }
  if (!transfer && ledger.fromWalletId) {
    /*
     * Fall back to the deterministic `PP-XFER-<id>` shape by matching the wallet and amount.
     *
     * Needed because a transfer the provider never acknowledged has a null `gateway_reference`,
     * and that is exactly the transfer somebody disputes. Bounded to one row and ordered newest
     * first rather than guessing across many: this is evidence to show an investigator, so a
     * probable match is useful and a silent wrong match is not — which is why the response
     * labels it (see `matchedBy` below).
     */
    const candidates = await db
      .select()
      .from(bankTransfers)
      .where(and(eq(bankTransfers.walletId, ledger.fromWalletId), eq(bankTransfers.amount, ledger.amount)))
      .orderBy(desc(bankTransfers.createdAt))
      .limit(1);
    if (candidates.length) transfer = { ...candidates[0], matchedBy: "wallet+amount (probable)" };
  }

  /*
   * ── THE PROVIDER THAT OPENED THE ACCOUNT THE MONEY ARRIVED IN ───────────────
   *
   * Read for inbound credits only, and read from `virtual_accounts.provider`, which is `NOT NULL`.
   * That column exists because of an incident recorded in `schema.ts`: before it, telling one
   * provider's account from another's meant regexing a bank name, and a `?? "9PSB"` fallback
   * "stamped the approved provider's name onto a record the approved provider never opened".
   *
   * So this is the one attribution on this screen that is genuinely settled in the data, and it is
   * read rather than assumed for exactly that reason. `"legacy"` — the default on rows written
   * before the column existed — deliberately maps to Unknown in `providerAttribution`, not to 9PSB.
   */
  let fundingAccountProvider: string | null | undefined;
  if (["deposit", "funding", "inbound_transfer"].includes(String(ledger.type ?? "").toLowerCase())) {
    fundingAccountProvider = null;
    /*
     * Keyed by USER, not by wallet — `virtual_accounts` has no wallet id. The user comes off the
     * credited wallet, so this is two hops and both are exact: no time windows, no amount matching.
     */
    const ownerId =
      ((walletById.get(ledger.toWalletId ?? -1)) as { userId?: string | null } | undefined)?.userId ??
      null;
    if (ownerId) {
      const [account] = await db
        .select({ provider: virtualAccounts.provider })
        .from(virtualAccounts)
        .where(eq(virtualAccounts.userId, ownerId))
        .limit(1)
        .catch(() => []);
      fundingAccountProvider = account?.provider ?? null;
    }
  }

  const keys = correlationKeys({ gatewayReference, bankTransferId: transfer?.id ?? null });

  // ── The card leg, via the hard link ────────────────────────────────────────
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

  // ── Provider receipts ──────────────────────────────────────────────────────
  /*
   * Matched on the RAW column with the prefixed shapes included explicitly, rather than
   * normalising in SQL. Postgres cannot use the unique index on (provider, event_ref) through a
   * regexp_replace, and this table grows with every webhook the platform ever receives.
   */
  const refCandidates = keys.flatMap((k) => [k, `receipt_${k}`]);
  const webhooks = keys.length
    ? await db
        .select()
        .from(webhookLogs)
        .where(
          or(
            inArray(webhookLogs.eventRef, refCandidates),
            // The released shape carries a timestamp, so it needs a pattern rather than equality.
            ...keys.map((k) => sql`${webhookLogs.eventRef} LIKE ${"released:%:" + k}`),
          ),
        )
        .orderBy(desc(webhookLogs.id))
        .limit(50)
    : [];

  /*
   * The replay queue stores a TRIMMED payload — `{ ref, kind, amount, accountNumber }` — with
   * headers redacted, because the raw bank-credit body is third-party PII. So there is no raw
   * provider JSON for wallet events anywhere in the database, and the trace says so rather than
   * showing an empty panel that reads like missing evidence.
   */
  const queue = keys.length
    ? await db
        .select()
        .from(webhookQueue)
        .where(or(...keys.map((k) => sql`${webhookQueue.payload} LIKE ${"%" + k + "%"}`)))
        .orderBy(desc(webhookQueue.id))
        .limit(20)
    : [];

  /*
   * `card_webhook_events` is the ONLY table holding a raw provider payload, and it has no Drizzle
   * export — it is created by migrate_security.ts and extended by migrate_swerv.ts — so it must
   * be queried with raw SQL. Parameterised, never interpolated.
   */
  let cardWebhookEvents: unknown[] = [];
  const cardId = (cardLeg?.withdrawal as any)?.cardId ?? null;
  if (cardId || keys.length) {
    /*
     * Built with `sql.join` so every reference is a bound parameter. The keys originate from
     * `gateway_transaction_reference`, which is a value a PROVIDER chose — never a string this
     * codebase can vouch for — so it must not reach the statement text even with hand-rolled
     * quote doubling.
     */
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
      // The table exists only after migrate_security has run. A trace must still render.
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

  /*
   * Idempotency is best-effort and labelled as such.
   *
   * There is no foreign key from `idempotency_keys` to a transaction — the only link is the
   * serialised HTTP response in `response_body`, which for money routes embeds the transaction.
   * So this searches by the owning user and a text match on the reference. Presented as
   * corroborating evidence, never as a join, because a false match here would attribute somebody
   * else's request to this transaction.
   */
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

  // ── The bill leg ────────────────────────────────────────────────────────────
  const billReconciliation = await buildBillReconciliation(ledger);

  const firstWebhook = webhooks[0] as any;

  return {
    ledger: {
      ...ledger,
      /*
       * Both zones, because the ledger stores UTC and every human involved in a Nigerian
       * dispute works in WAT. A timeline where one row is UTC and the customer's screenshot is
       * WAT is an hour-long argument about whether two events are the same event.
       */
      createdAtUtc: ledger.createdAt ? new Date(ledger.createdAt).toISOString() : null,
      createdAtWat: ledger.createdAt
        ? new Date(ledger.createdAt).toLocaleString("en-NG", { timeZone: "Africa/Lagos" })
        : null,
    },
    counterparties: {
      fromWallet: walletById.get(ledger.fromWalletId ?? -1) ?? null,
      toWallet: walletById.get(ledger.toWalletId ?? -1) ?? null,
    },
    idempotency,
    /*
     * ── WHOSE SYSTEM HOLDS THIS ────────────────────────────────────────────────
     *
     * Computed here, once, and returned as part of the trace rather than worked out in the UI. The
     * console had no answer for this at all: it printed "Provider reference" with no provider
     * beside it, inside a page whose tab and neighbouring panels all say 9PSB — so a card
     * reference read as a 9PSB one, which is the reported confusion.
     *
     * `conflict` is the part that earns its place. It compares the row's attribution against what
     * the reference's own shape suggests, and only speaks when both establish something. A card row
     * carrying `ref_…` agrees and stays silent; a row attributed to a bank rail carrying an
     * issuer-shaped reference does not, and that is the moment to read rather than press refund.
     */
    providerAttribution: (() => {
      const row = attributeRail({
        type: ledger.type,
        billProvider: ledger.billProvider ?? null,
        cardProvider: cardIssuer,
        fundingAccountProvider: fundingAccountProvider,
        hasTransferLeg: Boolean(transfer),
      });
      const reference = describeReference(gatewayReference);
      return { row, reference, conflict: attributionConflict(row, reference) };
    })(),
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
      gatewayReference,
      transferStatus: transfer?.status ?? null,
      transferCreatedAt: transfer?.createdAt ?? null,
      webhookAt: firstWebhook?.processedAt ?? null,
      webhookStatus: firstWebhook?.status ?? null,
      settledAt: (cardLeg?.withdrawal as any)?.confirmedAt ?? transfer?.refundActionedAt ?? null,
    }),
    evidenceGaps: describeEvidenceGaps({
      hasCardLeg: !!cardLeg,
      walletWebhookCount: webhooks.length,
    }),
    /*
     * Advertised by the API rather than hardcoded in the console, so the one place that knows
     * which endpoint owns which transition is the server. A future reader of the UI cannot
     * accidentally invent a shortcut.
     */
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
            endpoint: `/api/admin/users/${ownerUserId}/balance`,
            method: "PATCH",
            note: "Existing dual-controlled balance adjustment (USER_BALANCE_ADJUST). Requires a second approver.",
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

/**
 * The trace as CSV.
 *
 * Hand-rolled with the same quoting idiom as `GET /api/admin/export` and the STR export, rather
 * than adding a dependency for three lines. Every value is quoted and inner quotes are doubled,
 * because a merchant descriptor or a narration can and does contain commas.
 */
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
  /*
   * The bill leg goes in the export, flattened, because this file is what gets attached to a
   * customer complaint or a provider claim. The nested objects are pushed as their own sections so
   * the two numbers a bill dispute turns on — what we charged and what the provider charged us —
   * appear as plain rows rather than as JSON inside one cell.
   */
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
      /*
       * The token goes in the export because this file is what gets attached to a customer complaint,
       * and "we vended and here is the token we delivered" is the whole answer to an electricity
       * dispute. It is already visible to anyone entitled to run a trace.
       */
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

  /*
   * The gaps go in the EXPORT, not just the screen. This file is what gets attached to a
   * chargeback response or handed to a regulator, and a reader who finds no raw payload section
   * will otherwise conclude the evidence was withheld rather than never captured.
   */
  trace.evidenceGaps.forEach((g) =>
    lines.push([esc("not_captured"), esc(g.field), esc(g.reason)].join(",")),
  );

  return lines.join("\n");
}
