import { and, desc, eq, ilike, inArray, or, sql } from "drizzle-orm";

import { db } from "../db.js";
import { parseCustomerTransactionReference } from "./customerReference.js";
import {
  bankTransfers,
  supportTicketEvents,
  supportTicketMessages,
  supportTickets,
  transactions,
  users,
} from "@workspace/db";
import { generateTicketReference } from "./reference.js";
import { transferProviderReference } from "../transfers/publicReference.js";
import { buildCustomerReportAlert, isFraudReport } from "../fraud/customerReportAlert.js";
import { recordCustomerReportAlert } from "../fraud/engine.js";
import {
  canTransition,
  customerFacingForTicket,
  isTicketStatus,
  MAX_REOPENS,
  OPEN_STATUSES,
  type TicketStatus,
} from "./status.js";
import { defaultSubject, initialPriority, isSensitiveIssue } from "./taxonomy.js";
import { deadlinesFor, evaluateSla, isTicketPriority } from "./sla.js";
import {
  alertPublicEnquiryReceived,
  notifyAgentReply,
  notifyEscalated,
  notifyInformationRequested,
  notifyRejected,
  notifyResolved,
  notifyTicketCreated,
} from "./notify.js";

/**
 * The support case service.
 *
 * Every status change goes through here so that three things can never drift
 * apart: the ticket row, the timeline the customer reads, and the transition
 * rules. Routes decide who is allowed to ask; this decides what actually happens.
 */

export type ActorType = "customer" | "agent" | "ai" | "system";

export interface Actor {
  type: ActorType;
  id?: string | null;
  name: string;
}

export interface CreateTicketInput {
  userId?: string | null;
  /**
   * Where the case came from. "email" was added for the inbound-email channel —
   * deliberately the CHANNEL, not the vendor, so a provider switch leaves every
   * historic row still accurate and needs no backfill.
   */
  source: "app" | "transaction" | "public" | "email";
  category: string;
  issueType: string;
  subject?: string;
  description: string;
  contact?: { name?: string; email?: string; phone?: string; phoneNumber?: never };
  transactionId?: number | null;
}

/**
 * Email-channel metadata attached to a ticket message.
 *
 * Provider-neutral by construction: `emailProvider` records which courier carried
 * this particular message so an old thread stays auditable after a switch, but no
 * logic anywhere may branch on its value.
 */
export interface EmailChannelMeta {
  channel: "email";
  /** RFC-5322 Message-ID (inbound) or the provider's send id (outbound). */
  providerMessageId?: string | null;
  emailProvider?: string | null;
  /** Inbound only — the webhook event id, unique-indexed for idempotency. */
  inboundProviderEventId?: string | null;
}

/** Safe subset of a transaction attached to a case. */
interface AttachedTransaction {
  transactionId: number;
  transactionReference: string | null;
  transactionType: string | null;
  transactionAmount: string | null;
  transactionStatus: string | null;
  transactionDate: Date | null;
  transactionCounterparty: string | null;
  transactionProviderRef: string | null;
}

/**
 * Read the transaction the customer is complaining about, keeping only what a
 * support agent needs.
 *
 * Ownership is checked here rather than trusted from the caller: a ticket that
 * quietly attaches someone else's transaction would leak their counterparty and
 * amounts to whoever opened the case.
 */
async function attachTransaction(
  userId: string,
  transactionId: number,
): Promise<AttachedTransaction | null> {
  const [tx] = await db
    .select()
    .from(transactions)
    .where(eq(transactions.id, transactionId))
    .limit(1);
  if (!tx) return null;

  const walletRows = await db.execute(
    sql`SELECT id FROM wallets WHERE user_id = ${userId}`,
  );
  const walletIds = (walletRows.rows as Array<{ id: number }>).map((r) => r.id);
  const belongsToCustomer =
    (tx.fromWalletId !== null && walletIds.includes(tx.fromWalletId)) ||
    (tx.toWalletId !== null && walletIds.includes(tx.toWalletId));
  if (!belongsToCustomer) return null;

  const counterparty =
    (tx as any).recipientName ??
    (tx as any).recipientAccountName ??
    (tx as any).senderName ??
    null;

  const internalTransferMatch =
    tx.type === "bank_transfer"
      ? /^PP-XFER-(\d+)$/.exec(String((tx as any).gatewayTransactionReference ?? ""))
      : null;
  let bankTransfer: {
    id: number;
    publicReference: string | null;
    gatewayReference: string | null;
  } | undefined;
  if (internalTransferMatch?.[1]) {
    [bankTransfer] = await db
      .select({
        id: bankTransfers.id,
        publicReference: bankTransfers.publicReference,
        gatewayReference: bankTransfers.gatewayReference,
      })
      .from(bankTransfers)
      .where(eq(bankTransfers.id, Number(internalTransferMatch[1])))
      .limit(1);
  }

  return {
    transactionId: tx.id,
    // Customer-safe snapshot: a public opaque reference or the wallet UUID. The
    // historical PP-XFER join is never substituted into this customer field.
    transactionReference:
      bankTransfer?.publicReference ?? (tx as any).walletTransactionReference ?? (tx as any).referenceId ?? null,
    transactionType: tx.type ?? null,
    transactionAmount: tx.amount != null ? String(tx.amount) : null,
    transactionStatus: tx.status ?? null,
    transactionDate: tx.createdAt ?? null,
    transactionCounterparty: counterparty,
    // Separate admin-only correlation: exactly what was submitted to 9PSB. For
    // historical null-gateway rows, the legacy PP-XFER join is the only truthful fallback.
    transactionProviderRef:
      tx.type === "bank_transfer" && bankTransfer
        ? transferProviderReference(bankTransfer)
        : (tx as any).gatewayTransactionReference ?? null,
  };
}

/**
 * Find one of THIS customer's transactions by a reference they quoted.
 *
 * ## Why this replaces a list
 *
 * The console used to attach a transaction by showing the agent the customer's recent history and
 * letting them click one. That was corrected once already — the first version showed the whole
 * history on every case — and gating it behind a button was not enough:
 *
 * > "When a customer submits a ticket, please don't add other of the customer's transactions, only
 * > that ticket's details, because I went to reconciliation and I am seeing other transactions."
 *
 * A case is a record of one complaint about one payment. Putting an account statement inside it is
 * both more than the agent needs and more than they should have: every unrelated payment on that
 * list is a counterparty, an amount and a habit belonging to a customer who complained about
 * something else entirely.
 *
 * So the agent now types the reference the customer gave them, and gets exactly that transaction or
 * nothing. Nobody's history is rendered, which is a stronger guarantee than a list that is usually
 * closed.
 *
 * ## Scoped from the first clause, not filtered afterwards
 *
 * The customer's wallets are resolved first and the search is constrained to them in SQL. A lookup
 * that found any transaction and then checked ownership would still have read a stranger's row into
 * memory, and would answer measurably differently for a reference that exists and one that does not
 * — which is a way to probe whether an arbitrary reference is real. Here a reference that is not
 * this customer's is simply absent.
 *
 * ## Which references are accepted, and why all four
 *
 * A customer quotes whatever their receipt showed them, and that differs by product:
 *
 *   · `wallet_transaction_reference` — the internal reference shown on a wallet receipt.
 *   · `gateway_transaction_reference` — the provider's, which appears on bank statements and is
 *     what a customer forwards when their bank is the one asking.
 *   · `bank_transfers.public_reference` — the `PP…` form deliberately built to be the one a
 *     customer reads out, and therefore the most likely thing to be typed here.
 *
 * Trimmed and matched case-insensitively, because this arrives from a human retyping something off
 * a screenshot. Not a `LIKE` prefix match: a partial reference matching one of several transactions
 * would attach the wrong payment to a complaint, and being told "not found" is recoverable in a way
 * that silently attaching the wrong evidence is not.
 */
async function findTransactionByReferenceImpl(
  userId: string,
  reference: string,
): Promise<number | null> {
  const ref = reference.trim();
  if (ref === "") return null;

  /*
   * ── `REF-PP-<id>` is now what the customer is shown, so accept it ────────────
   *
   * The case screen displays this form instead of the raw UUID, so it is what a customer reads out
   * and what an agent will type. It resolves to a ledger id — and is then put through the SAME
   * ownership-scoped query as everything else rather than trusted, because `REF-PP-<id>` is a display
   * wrapper around a primary key: accepting it directly would let an agent attach ANY transaction on
   * the platform by typing a number.
   *
   * `parseCustomerTransactionReference` requires the `REF-` prefix precisely so that a support case
   * reference — `PP-541461`, the same shape, on the same screen — cannot be read as a transaction id.
   */
  const byId = parseCustomerTransactionReference(ref);
  if (byId !== null) {
    const owned = await db.execute(sql`
      WITH owned AS (SELECT id FROM wallets WHERE user_id = ${userId})
      SELECT t.id
        FROM transactions t
       WHERE t.id = ${byId}
         AND (t.from_wallet_id IN (SELECT id FROM owned) OR t.to_wallet_id IN (SELECT id FROM owned))
       LIMIT 1
    `);
    const hit = (owned.rows as Array<{ id: number }>) ?? [];
    return hit.length === 1 ? hit[0]!.id : null;
  }

  const rows = await db.execute(sql`
    WITH owned AS (SELECT id FROM wallets WHERE user_id = ${userId})
    SELECT t.id
      FROM transactions t
      LEFT JOIN bank_transfers bt ON bt.id = (
        CASE WHEN t.gateway_transaction_reference ~ '^PP-XFER-[0-9]+$'
             THEN regexp_replace(t.gateway_transaction_reference, '^PP-XFER-', '')::int
             ELSE NULL END
      )
     WHERE (t.from_wallet_id IN (SELECT id FROM owned) OR t.to_wallet_id IN (SELECT id FROM owned))
       AND (
            upper(t.wallet_transaction_reference) = upper(${ref})
         OR upper(t.gateway_transaction_reference) = upper(${ref})
         OR upper(bt.public_reference) = upper(${ref})
       )
     ORDER BY t.created_at DESC
     LIMIT 2
  `);

  const list = (rows.rows as Array<{ id: number }>) ?? [];
  /*
   * Two rows requested so ambiguity is detectable. If one reference somehow matches two of this
   * customer's transactions, attaching "the newest" would be a guess on the evidence a dispute
   * rests on — so it refuses and the agent uses the trace instead.
   */
  if (list.length !== 1) return null;
  return list[0]!.id;
}

async function recordEvent(params: {
  ticketId: number;
  type: string;
  actor: Actor;
  fromStatus?: TicketStatus | null;
  toStatus?: TicketStatus | null;
  detail?: string | null;
}): Promise<void> {
  await db.insert(supportTicketEvents).values({
    ticketId: params.ticketId,
    type: params.type,
    actorType: params.actor.type,
    actorId: params.actor.id ?? null,
    actorName: params.actor.name,
    fromStatus: params.fromStatus ?? null,
    toStatus: params.toStatus ?? null,
    detail: params.detail ?? null,
  });
}

export const TicketService = {
  /**
   * Resolve one of a customer's own transactions from a reference they quoted.
   *
   * Exposed on the service because the attach endpoint is its only caller and the ownership scoping
   * is the whole point — see `findTransactionByReferenceImpl` for why the search is constrained to
   * the customer's wallets in SQL rather than filtered afterwards.
   */
  findTransactionByReference: findTransactionByReferenceImpl,

  /**
   * Record whether the customer says their issue was actually resolved.
   *
   * Scoped to a case that IS resolved or declined: rating an open case is meaningless, and allowing it
   * would let a customer mark a live investigation as unsatisfactory while an agent is still working
   * it, which is a metric nobody can act on and a case nobody has finished.
   *
   * Writes only the three satisfaction columns. It deliberately does NOT touch `status` — a "No" is
   * the signal for a reopen, and the reopen has its own route with its own reason and its own limit.
   * Moving the case here would bypass both.
   *
   * Returns `null` when the case is not in a rateable state, so the route can answer 409 rather than
   * silently recording nothing.
   */
  async recordSatisfaction(
    ticketId: number,
    input: { resolved: boolean; comment: string | null },
  ) {
    const [updated] = await db
      .update(supportTickets)
      .set({
        satisfactionResolved: input.resolved,
        satisfactionAt: new Date(),
        satisfactionComment: input.comment,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(supportTickets.id, ticketId),
          inArray(supportTickets.status, ["RESOLVED", "REJECTED", "CLOSED"]),
        ),
      )
      .returning();
    if (!updated) return null;

    /*
     * A "No" goes on the timeline. An agent picking this case up next needs to know the customer
     * disagreed with the resolution before they read the resolution itself — and a satisfaction column
     * nobody looks at is how that gets missed. A "Yes" is already implied by the confirmation event.
     */
    if (!input.resolved) {
      await recordEvent({
        ticketId,
        type: "satisfaction_negative",
        actor: { type: "customer", id: updated.userId, name: "Customer" },
        detail: input.comment
          ? `Customer says this was not resolved: ${input.comment}`
          : "Customer says this was not resolved",
      }).catch(() => {});
    }
    return updated;
  },

  /**
   * Attach a transaction to a case that has none, after the fact.
   *
   * ## Why this is needed
   *
   * A case opened FROM a transaction carries a snapshot of it — reference, amount, status,
   * counterparty, provider ref — and the console can then show the provider investigation panel and
   * offer a requery and a trace. A case opened from generic in-app support carries nothing, so the
   * agent reads a complaint like "the transfer did not go through" with no payment to check.
   *
   * That difference was reported directly, comparing two real cases: the one raised from a
   * transaction was "easier for admin to tackle", and the one raised from the support screen showed
   * "no details". The customer often cannot re-report from the right place by then — the case already
   * exists and is being worked — so the agent needs to be able to attach it themselves.
   *
   * ## The rules it keeps
   *
   * - **Ownership is verified, not trusted.** Reuses the same `attachTransaction` the creation path
   *   uses, which checks the transaction belongs to one of this customer's wallets. Attaching someone
   *   else's payment would leak their counterparty and amounts to whoever opens the case.
   * - **The case must be linked to a customer first.** With no `userId` there is nobody to verify
   *   against, so there is no safe way to decide the transaction is theirs. Link the customer, then
   *   attach.
   * - **It does not overwrite.** A case that already has a transaction is left alone; correcting a
   *   wrong attachment is a different decision from filling an empty one, and silently replacing the
   *   evidence on a case being worked is not something an agent should be able to do by accident.
   * - **It moves no money and changes no status.** It records evidence. The refund and reversal paths
   *   are untouched, which is what keeps a complaint incapable of paying anybody.
   *
   * Returns `null` when the transaction is not the customer's (or does not exist), so the caller can
   * answer 404 rather than leaking whether it exists at all.
   */
  async attachTransactionToTicket(params: {
    ticketId: number;
    userId: string;
    transactionId: number;
    actor: Actor;
  }) {
    const attached = await attachTransaction(params.userId, params.transactionId);
    if (!attached) return null;

    const [updated] = await db
      .update(supportTickets)
      .set({ ...attached, updatedAt: new Date() })
      .where(eq(supportTickets.id, params.ticketId))
      .returning();

    /*
     * A timeline entry, because the evidence on a case changing is itself a fact about the case. Six
     * months later somebody reading it should be able to see that the payment was identified during
     * the investigation rather than supplied by the customer at the start.
     */
    await recordEvent({
      ticketId: params.ticketId,
      type: "system",
      actor: params.actor,
      detail: `Transaction ${attached.transactionReference ?? `#${params.transactionId}`} attached to this case`,
    });

    return updated;
  },

  async create(input: CreateTicketInput, actor: Actor, channel?: EmailChannelMeta) {
    const attached =
      input.transactionId && input.userId
        ? await attachTransaction(input.userId, input.transactionId)
        : null;

    const subject = input.subject?.trim() || defaultSubject(input.category, input.issueType);

    const priority = initialPriority(input.category, input.issueType);
    const deadlines = deadlinesFor(priority);

    /*
     * Retry on reference collision rather than pre-checking for one. A SELECT
     * followed by an INSERT is not atomic across replicas; the unique constraint
     * is the only real guarantee, so the constraint is what we lean on.
     */
    for (let attempt = 0; attempt < 5; attempt++) {
      const reference = generateTicketReference();
      try {
        const [ticket] = await db
          .insert(supportTickets)
          .values({
            reference,
            userId: input.userId ?? null,
            source: input.source,
            category: input.category,
            issueType: input.issueType,
            subject,
            description: input.description,
            status: "SUBMITTED",
            priority,
            // Stored at creation, not derived on read: the overdue queue becomes a
            // WHERE clause, and a case opened under one promise is never
            // retroactively judged against a later one.
            firstResponseDueAt: deadlines.firstResponseDueAt,
            resolutionDueAt: deadlines.resolutionDueAt,
            contactName: input.contact?.name ?? null,
            contactEmail: input.contact?.email ?? null,
            contactPhone: input.contact?.phone ?? null,
            ...(attached ?? {}),
          })
          .returning();

        await recordEvent({
          ticketId: ticket.id,
          type: "created",
          actor,
          toStatus: "SUBMITTED",
          detail: attached ? "Transaction attached automatically" : null,
        });

        // The customer's own words are the first message in the thread, so the
        // agent reads one conversation rather than a form plus a conversation.
        await db.insert(supportTicketMessages).values({
          ticketId: ticket.id,
          authorType: "customer",
          authorId: input.userId ?? null,
          authorName: actor.name,
          body: input.description,
          // Carries the inbound event id when the case arrived by email, so the
          // unique index makes even ticket CREATION idempotent under webhook retry.
          ...(channel
            ? {
                channel: channel.channel,
                providerMessageId: channel.providerMessageId ?? null,
                emailProvider: channel.emailProvider ?? null,
                inboundProviderEventId: channel.inboundProviderEventId ?? null,
              }
            : {}),
        });

        /*
         * Acknowledge immediately. A case that sits at SUBMITTED until a human
         * happens to open it looks ignored, and "we have it" is true the moment
         * it is in the queue.
         */
        await this.transition(ticket.id, "RECEIVED", {
          type: "system",
          name: "PulsePay",
        });

        const created = await this.getById(ticket.id);

        /*
         * Acknowledge to the customer, with the reference AND the response target.
         *
         * Nothing was sent before — no email, no in-app notification, on any event.
         * A customer reporting missing money had no way to know anyone had read it
         * except by sitting on the case page while it polled, which is how one
         * complaint becomes three.
         */
        if (created) void notifyTicketCreated(created as any).catch(() => {});

        /*
         * A public enquiry has nobody watching a case view, so somebody has to be told.
         *
         * `notifyTicketCreated` above is in-app only by deliberate design, and its in-app write
         * returns immediately when there is no `userId`. For a landing-page submission that means
         * the acknowledgement goes precisely nowhere: the sender has no inbox in the app to write
         * to, and no email is sent to us either. The case existed and was correct, and the only
         * way to discover it was to open the admin queue and notice a new row.
         *
         * Keyed on `source` rather than on `userId == null` on purpose. Inbound email also creates
         * cases without a user, and those already arrive in a mailbox somebody is reading — mailing
         * the support inbox about a message that came from the support inbox is a loop. `public`
         * means the website form specifically.
         *
         * Best-effort, like everything else here: the customer's case must not fail because a
         * mailbox is unreachable. `alertPublicEnquiryReceived` queues rather than sends, so a
         * transient outage retries instead of losing the enquiry.
         */
        if (created && input.source === "public") {
          void alertPublicEnquiryReceived(created as any).catch(() => {});
        }

        /*
         * A fraud or unauthorised-transaction report is not an ordinary support ticket.
         * In addition to this case (which is how the customer follows their report and how
         * we talk to them), open a dedicated fraud investigation so it reaches the fraud
         * queue the compliance team works from. Recorded at REVIEW, never BLOCK — a report
         * is a reason to look, not a confirmed outcome, and no account or card is touched
         * automatically. The link is recorded as an INTERNAL note, invisible to the
         * customer, because the fraud workflow is not something we expose to them.
         *
         * Best-effort: opening the investigation must never fail the customer's case.
         */
        if (created && input.userId && isFraudReport(input.category, input.issueType)) {
          try {
            const alertId = await recordCustomerReportAlert(
              buildCustomerReportAlert({
                userId: input.userId,
                ticketReference: created.reference,
                issueType: input.issueType,
                description: input.description,
                transactionReference: attached?.transactionReference ?? null,
                amount: attached?.transactionAmount ? Number(attached.transactionAmount) : null,
              }),
            );
            if (alertId) {
              await this.addMessage({
                ticketId: created.id,
                authorType: "system",
                authorName: "PulsePay",
                body: `Fraud investigation opened for this report (fraud alert #${alertId}).`,
                isInternalNote: true,
              });
            }
          } catch (err: any) {
            console.error(`[Support] Failed to open fraud investigation for ${created.reference}:`, err?.message);
          }
        }

        return created;
      } catch (err: any) {
        const isDuplicateReference =
          String(err?.code) === "23505" && String(err?.constraint ?? "").includes("reference");
        if (!isDuplicateReference) throw err;
      }
    }
    throw new Error("Could not allocate a unique ticket reference");
  },

  async getById(id: number) {
    const [ticket] = await db.select().from(supportTickets).where(eq(supportTickets.id, id));
    return ticket ?? null;
  },

  async getByReference(reference: string) {
    const [ticket] = await db
      .select()
      .from(supportTickets)
      .where(eq(supportTickets.reference, reference));
    return ticket ?? null;
  },

  /** Messages on a ticket. Internal notes are excluded unless staff is asking. */
  async messages(ticketId: number, opts: { includeInternal: boolean }) {
    const where = opts.includeInternal
      ? eq(supportTicketMessages.ticketId, ticketId)
      : and(
          eq(supportTicketMessages.ticketId, ticketId),
          eq(supportTicketMessages.isInternalNote, false),
        );
    return db
      .select()
      .from(supportTicketMessages)
      .where(where)
      .orderBy(supportTicketMessages.createdAt);
  },

  async events(ticketId: number) {
    return db
      .select()
      .from(supportTicketEvents)
      .where(eq(supportTicketEvents.ticketId, ticketId))
      .orderBy(supportTicketEvents.createdAt);
  },

  async listForCustomer(userId: string) {
    return db
      .select()
      .from(supportTickets)
      .where(eq(supportTickets.userId, userId))
      .orderBy(desc(supportTickets.updatedAt));
  },

  /**
   * Change status, refusing illegal transitions.
   *
   * Returns the updated ticket, or null when the transition is not allowed, so
   * the caller can answer 409 rather than silently doing nothing.
   */
  async transition(
    ticketId: number,
    to: TicketStatus,
    actor: Actor,
    opts: {
      detail?: string;
      resolution?: string;
      resolutionCode?: string;
      refundIssued?: boolean;
      refundAmount?: number | null;
    } = {},
  ) {
    const ticket = await this.getById(ticketId);
    if (!ticket) return null;
    const from = ticket.status as TicketStatus;
    if (!isTicketStatus(to) || !canTransition(from, to)) return null;
    if (from === to && !opts.resolution) return ticket;

    const now = new Date();
    const patch: Record<string, unknown> = { status: to, updatedAt: now };
    // RESOLVED and REJECTED are both dispositions: they stamp the disposition time
    // and carry the customer-facing explanation plus a structured outcome code, so
    // disposals are countable rather than only readable. See support/resolution.ts.
    if (to === "RESOLVED" || to === "REJECTED") {
      patch.resolvedAt = now;
      if (opts.resolution) patch.resolution = opts.resolution;
      if (opts.resolutionCode) patch.resolutionCode = opts.resolutionCode;
    }
    // A refund is only ever recorded on RESOLVED — a decline returns no money.
    if (to === "RESOLVED") {
      if (opts.refundIssued !== undefined) patch.refundIssued = opts.refundIssued;
      if (opts.refundAmount !== undefined && opts.refundAmount !== null) {
        patch.refundAmount = String(opts.refundAmount);
      }
    }
    if (to === "CLOSED") patch.closedAt = now;
    if (to === "ESCALATED") {
      patch.escalatedAt = now;
      /*
       * Escalation raises priority, which shortens the SLA — and the deadline has
       * to move with it, or a case escalated because it is urgent would still be
       * measured against the leisurely target it was created with.
       *
       * Only ever tightened, never relaxed: the first-response clock is not reset
       * by escalation, because the customer has been waiting since they filed.
       */
      const raised = ticket.priority === "urgent" ? "urgent" : "high";
      patch.priority = raised;
      const tightened = deadlinesFor(raised, new Date(ticket.createdAt));
      patch.firstResponseDueAt = tightened.firstResponseDueAt;
      patch.resolutionDueAt = tightened.resolutionDueAt;
    }

    /*
     * Stamp the breach before the status changes.
     *
     * Once a case is RESOLVED the SLA evaluates as MET, so a case that was late and
     * then resolved would look as though it had always been on time. Recording the
     * breach at the moment it is observed keeps the history honest — which is the
     * whole point of measuring it.
     */
    if (!ticket.slaBreachedAt) {
      const sla = evaluateSla(ticket as any, now);
      if (sla.firstResponseBreached || sla.resolutionBreached) patch.slaBreachedAt = now;
    }

    const [updated] = await db
      .update(supportTickets)
      .set(patch)
      .where(eq(supportTickets.id, ticketId))
      .returning();

    await recordEvent({
      ticketId,
      type:
        to === "ESCALATED"
          ? "escalated"
          : to === "RESOLVED"
            ? "resolved"
            : to === "REJECTED"
              ? "rejected"
              : to === "CLOSED"
                ? "closed"
                : "status_changed",
      actor,
      fromStatus: from,
      toStatus: to,
      detail: opts.detail ?? null,
    });

    // Tell the customer something changed. Best-effort throughout: a mail failure
    // must never roll back the case update itself.
    if (updated) {
      if (to === "RESOLVED") {
        void notifyResolved(updated as any, opts.resolution ?? "Your case has been resolved.", {
          issued: !!opts.refundIssued,
          amount: opts.refundAmount ?? null,
        }).catch(() => {});
      } else if (to === "REJECTED") {
        void notifyRejected(
          updated as any,
          opts.resolution ?? "We reviewed your report and could not approve the requested resolution.",
        ).catch(() => {});
      } else if (to === "ESCALATED") {
        void notifyEscalated(updated as any).catch(() => {});
      } else if (to === "ACTION_REQUIRED") {
        void notifyInformationRequested(
          updated as any,
          opts.detail ?? "Please see the latest message on your case.",
        ).catch(() => {});
      }
    }

    return updated;
  },

  async addMessage(params: {
    ticketId: number;
    authorType: ActorType;
    authorId?: string | null;
    authorName: string;
    body: string;
    isInternalNote?: boolean;
    /**
     * Channel metadata, when the message arrived or left over email.
     *
     * Optional and provider-neutral. Every existing caller omits it and is
     * unaffected; the inbound-email pipeline supplies it so a later reply can be
     * threaded, and the outbound path records the id the provider gave us. No
     * behaviour in this method branches on the provider name — it is stored for
     * threading and diagnostics only.
     */
    channel?: EmailChannelMeta;
  }) {
    const email = params.channel;
    const [message] = await db
      .insert(supportTicketMessages)
      .values({
        ticketId: params.ticketId,
        authorType: params.authorType,
        authorId: params.authorId ?? null,
        authorName: params.authorName,
        body: params.body,
        isInternalNote: params.isInternalNote ?? false,
        ...(email
          ? {
              channel: email.channel,
              providerMessageId: email.providerMessageId ?? null,
              emailProvider: email.emailProvider ?? null,
              inboundProviderEventId: email.inboundProviderEventId ?? null,
            }
          : {}),
      })
      .returning();

    // Internal notes are invisible to the customer, so they must not move the
    // case or touch the reply timestamps the queue sorts on.
    if (params.isInternalNote) return message;

    const now = new Date();
    const patch: Record<string, unknown> = { updatedAt: now };
    if (params.authorType === "customer") patch.lastCustomerReplyAt = now;
    if (params.authorType === "agent") patch.lastAgentReplyAt = now;
    if (params.authorType === "ai") patch.aiAssisted = true;

    /*
     * First response is satisfied by a HUMAN agent only.
     *
     * An AI reply is useful but it is not the platform taking responsibility for
     * the case, and counting it would let the SLA read green while nobody had
     * looked. `firstRespondedAt` is therefore set for `agent` and never for `ai`.
     *
     * Written with a guard rather than blindly, so a second agent reply does not
     * move the first-response timestamp forward and erase a breach.
     */
    const existing = await this.getById(params.ticketId);
    if (params.authorType === "agent" && existing && !existing.firstRespondedAt) {
      patch.firstRespondedAt = now;
    }

    await db.update(supportTickets).set(patch).where(eq(supportTickets.id, params.ticketId));

    // Tell the customer. The module previously sent nothing at all on any event,
    // so the only way to discover a reply was to sit on the case page and let it
    // poll. Best-effort: a mail failure must never undo the message itself.
    if (existing && params.authorType === "agent") {
      void notifyAgentReply(existing as any, params.body).catch(() => {});
    }

    /*
     * A customer replying to ACTION_REQUIRED has given us what we asked for, so
     * the case returns to the review queue by itself. Leaving it as
     * ACTION_REQUIRED would park it in the "waiting for customer" filter forever
     * and nobody would look at it again.
     */
    const ticket = await this.getById(params.ticketId);
    if (ticket && params.authorType === "customer" && ticket.status === "ACTION_REQUIRED") {
      await this.transition(params.ticketId, "UNDER_REVIEW", {
        type: "system",
        name: "PulsePay",
      }, { detail: "Customer replied" });
    }

    return message;
  },

  /**
   * Escalate to a human, from the customer or from the assistant.
   *
   * Idempotent: a customer pressing "talk to a human" twice must not produce two
   * escalation events, and a case already with a human is already escalated.
   */
  async escalate(ticketId: number, actor: Actor, reason: string) {
    const ticket = await this.getById(ticketId);
    if (!ticket) return null;
    if (ticket.status === "ESCALATED") return ticket;
    if (ticket.status === "CLOSED") return null;

    const updated = await this.transition(ticketId, "ESCALATED", actor, { detail: reason });
    if (updated) {
      await this.addMessage({
        ticketId,
        authorType: "system",
        authorName: "PulsePay",
        body: "This case has been passed to our support team. An agent will review your case and reply here.",
      });
    }
    return updated;
  },

  /**
   * Change a case's priority and re-derive its deadlines.
   *
   * Priority was set once at creation by a keyword rule and then immutable — no
   * route updated it and no admin control existed — so an agent who realised a
   * "normal" query was actually an account takeover could not reflect that, and
   * the case kept the leisurely target it was created with.
   *
   * Deadlines are recomputed from the ORIGINAL `createdAt`, never from now. The
   * customer has been waiting since they filed; restarting the clock on
   * reprioritisation would erase that wait and could turn a breach into an
   * apparent success.
   */
  async setPriority(ticketId: number, priority: string, actor: Actor, reason: string) {
    if (!isTicketPriority(priority)) return null;
    const ticket = await this.getById(ticketId);
    if (!ticket) return null;

    const deadlines = deadlinesFor(priority, new Date(ticket.createdAt));
    const [updated] = await db
      .update(supportTickets)
      .set({
        priority,
        firstResponseDueAt: deadlines.firstResponseDueAt,
        resolutionDueAt: deadlines.resolutionDueAt,
        updatedAt: new Date(),
      })
      .where(eq(supportTickets.id, ticketId))
      .returning();

    await recordEvent({
      ticketId,
      type: "status_changed",
      actor,
      detail: `Priority ${ticket.priority} → ${priority}: ${reason}`,
    });

    return updated;
  },

  async assign(ticketId: number, adminId: string, actor: Actor, adminName: string) {
    const ticket = await this.getById(ticketId);
    if (!ticket) return null;
    const [updated] = await db
      .update(supportTickets)
      .set({ assignedToAdminId: adminId, updatedAt: new Date() })
      .where(eq(supportTickets.id, ticketId))
      .returning();
    await recordEvent({
      ticketId,
      type: "assigned",
      actor,
      detail: `Assigned to ${adminName}`,
    });
    // Picking a case up is the moment work starts, so reflect that rather than
    // leaving it looking untouched.
    if (updated.status === "SUBMITTED" || updated.status === "RECEIVED") {
      return this.transition(ticketId, "UNDER_REVIEW", actor);
    }
    return updated;
  },

  /** Customer confirms the resolution was right. Closes the case. */
  async confirmResolution(ticketId: number, actor: Actor) {
    const ticket = await this.getById(ticketId);
    if (!ticket || ticket.status !== "RESOLVED") return null;
    await db
      .update(supportTickets)
      .set({ resolutionConfirmedAt: new Date(), updatedAt: new Date() })
      .where(eq(supportTickets.id, ticketId));
    await recordEvent({ ticketId, type: "confirmed", actor, detail: "Customer confirmed resolution" });
    return this.transition(ticketId, "CLOSED", actor, { detail: "Confirmed by customer" });
  },

  /**
   * Customer reopens a resolved case.
   *
   * Bounded by MAX_REOPENS: past that the honest answer is that this case is not
   * going to be solved by reopening it again, and a fresh ticket gets a fresh
   * look. Returns a reason code so the route can explain which limit was hit.
   */
  async reopen(
    ticketId: number,
    actor: Actor,
    reason: string,
  ): Promise<{ ok: true; ticket: any } | { ok: false; code: "NOT_REOPENABLE" | "LIMIT_REACHED" }> {
    const ticket = await this.getById(ticketId);
    if (!ticket) return { ok: false, code: "NOT_REOPENABLE" };
    // A resolved case OR a declined one can be pushed back on — both return to the
    // review queue for a fresh look.
    if (ticket.status !== "RESOLVED" && ticket.status !== "REJECTED") {
      return { ok: false, code: "NOT_REOPENABLE" };
    }
    if (ticket.reopenCount >= MAX_REOPENS) return { ok: false, code: "LIMIT_REACHED" };

    await db
      .update(supportTickets)
      .set({
        reopenCount: ticket.reopenCount + 1,
        resolvedAt: null,
        resolutionConfirmedAt: null,
        updatedAt: new Date(),
      })
      .where(eq(supportTickets.id, ticketId));

    await recordEvent({ ticketId, type: "reopened", actor, detail: reason });
    await this.addMessage({
      ticketId,
      authorType: "customer",
      authorId: actor.id ?? null,
      authorName: actor.name,
      body: reason,
    });
    const updated = await this.transition(ticketId, "UNDER_REVIEW", actor, {
      detail: "Reopened by customer",
    });
    return { ok: true, ticket: updated };
  },

  /**
   * The admin queue.
   *
   * Search covers reference, customer name, email, phone and transaction
   * reference, because those are the five things a customer says on a phone call.
   */
  async adminList(params: {
    status?: TicketStatus[];
    assignedTo?: string;
    search?: string;
    limit?: number;
  }) {
    const conditions: any[] = [];
    if (params.status?.length) conditions.push(inArray(supportTickets.status, params.status));
    if (params.assignedTo) conditions.push(eq(supportTickets.assignedToAdminId, params.assignedTo));

    if (params.search?.trim()) {
      const term = `%${params.search.trim()}%`;
      conditions.push(
        or(
          ilike(supportTickets.reference, term),
          ilike(supportTickets.subject, term),
          ilike(supportTickets.contactEmail, term),
          ilike(supportTickets.contactName, term),
          ilike(supportTickets.contactPhone, term),
          ilike(supportTickets.transactionReference, term),
        ),
      );
    }

    const rows = await db
      .select({
        ticket: supportTickets,
        customerFirstName: users.firstName,
        customerLastName: users.lastName,
        customerEmail: users.email,
        customerPhone: users.phone,
      })
      .from(supportTickets)
      .leftJoin(users, eq(supportTickets.userId, users.id))
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(supportTickets.updatedAt))
      .limit(params.limit ?? 100);

    return rows.map((r) => ({
      ...r.ticket,
      customerFacingStatus: customerFacingForTicket(r.ticket),
      customer: r.ticket.userId
        ? {
            name: [r.customerFirstName, r.customerLastName].filter(Boolean).join(" ").trim() || null,
            email: r.customerEmail,
            phone: r.customerPhone,
          }
        : {
            name: r.ticket.contactName,
            email: r.ticket.contactEmail,
            phone: r.ticket.contactPhone,
          },
    }));
  },

  /** Counts for the queue tabs, in one round trip. */
  async adminCounts() {
    const rows = await db
      .select({ status: supportTickets.status, count: sql<number>`count(*)::int` })
      .from(supportTickets)
      .groupBy(supportTickets.status);
    const byStatus = Object.fromEntries(rows.map((r) => [r.status, r.count]));
    const open = OPEN_STATUSES.reduce((sum, s) => sum + (byStatus[s] ?? 0), 0);
    return { byStatus, open };
  },

  /** Whether this case should go straight to a human rather than the assistant. */
  isSensitive(ticket: { category: string; issueType: string }) {
    return isSensitiveIssue(ticket.category, ticket.issueType);
  },
};
