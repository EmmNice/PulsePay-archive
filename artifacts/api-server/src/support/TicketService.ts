import { and, desc, eq, ilike, inArray, isNull, or, sql } from "drizzle-orm";

import { db } from "../db.js";
import { parseCustomerTransactionReference } from "./customerReference.js";
import { uuidPrefixFromDisplayReference } from "../transactions/displayReference.js";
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
  isSettled,
  isTicketStatus,
  MAX_REOPENS,
  OPEN_STATUSES,
  type TicketStatus,
} from "./status.js";
import { defaultSubject, initialPriority, isSensitiveIssue } from "./taxonomy.js";
import { deadlinesFor, evaluateSla, isTicketPriority } from "./sla.js";
import { DEFAULT_DESK_DEPARTMENT } from "./departments.js";
import {
  alertPublicEnquiryReceived,
  notifyAgentReply,
  notifyEscalated,
  notifyInformationRequested,
  notifyRejected,
  notifyResolved,
  notifyTicketCreated,
} from "./notify.js";

export type ActorType = "customer" | "agent" | "ai" | "system";

type DeskScope = { all: true } | { all: false; departments: string[]; includeDefault: boolean };

/** The SQL for "cases in the queues this agent works". Undefined means no limit. */
function scopeCondition(scope?: DeskScope) {
  if (!scope || scope.all) return undefined;
  const parts: any[] = [];
  if (scope.departments.length) parts.push(inArray(supportTickets.department, scope.departments));
  if (scope.includeDefault) parts.push(isNull(supportTickets.department));
  // An agent with no queue sees nothing, rather than everything.
  return parts.length ? or(...parts) : sql`false`;
}

export interface Actor {
  type: ActorType;
  id?: string | null;
  name: string;
}

export interface CreateTicketInput {
  userId?: string | null;
  /** "admin": opened by a staff member on the customer's behalf. */
  source: "app" | "transaction" | "public" | "email" | "admin";
  category: string;
  issueType: string;
  subject?: string;
  description: string;
  contact?: { name?: string; email?: string; phone?: string; phoneNumber?: never };
  transactionId?: number | null;
}

export interface EmailChannelMeta {
  channel: "email";
  providerMessageId?: string | null;
  emailProvider?: string | null;
  inboundProviderEventId?: string | null;
}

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
    transactionReference:
      bankTransfer?.publicReference ?? (tx as any).walletTransactionReference ?? (tx as any).referenceId ?? null,
    transactionType: tx.type ?? null,
    transactionAmount: tx.amount != null ? String(tx.amount) : null,
    transactionStatus: tx.status ?? null,
    transactionDate: tx.createdAt ?? null,
    transactionCounterparty: counterparty,
    transactionProviderRef:
      tx.type === "bank_transfer" && bankTransfer
        ? transferProviderReference(bankTransfer)
        : (tx as any).gatewayTransactionReference ?? null,
  };
}

async function findTransactionByReferenceImpl(
  userId: string,
  reference: string,
): Promise<number | null> {
  const ref = reference.trim();
  if (ref === "") return null;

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

  // The short reference shown on case screens and receipts (transactions/displayReference.ts):
  // a prefix of the row's own wallet UUID. Owner-scoped like every other match here.
  const uuidPrefix = uuidPrefixFromDisplayReference(ref);
  if (uuidPrefix !== null) {
    const derived = await db.execute(sql`
      WITH owned AS (SELECT id FROM wallets WHERE user_id = ${userId})
      SELECT t.id
        FROM transactions t
       WHERE (t.from_wallet_id IN (SELECT id FROM owned) OR t.to_wallet_id IN (SELECT id FROM owned))
         AND left(replace(t.wallet_transaction_reference::text, '-', ''), 15) = ${uuidPrefix}
       LIMIT 2
    `);
    const hit = (derived.rows as Array<{ id: number }>) ?? [];
    if (hit.length === 1) return hit[0]!.id;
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
  findTransactionByReference: findTransactionByReferenceImpl,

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

        await db.insert(supportTicketMessages).values({
          ticketId: ticket.id,
          // A case opened by staff starts with the agent's note, not words put in the customer's mouth.
          authorType: input.source === "admin" ? "agent" : "customer",
          authorId: input.source === "admin" ? actor.id ?? null : input.userId ?? null,
          authorName: input.source === "admin" ? "PulsePay Support" : actor.name,
          body: input.description,
          ...(channel
            ? {
                channel: channel.channel,
                providerMessageId: channel.providerMessageId ?? null,
                emailProvider: channel.emailProvider ?? null,
                inboundProviderEventId: channel.inboundProviderEventId ?? null,
              }
            : {}),
        });

        await this.transition(ticket.id, "RECEIVED", {
          type: "system",
          name: "PulsePay",
        });

        const created = await this.getById(ticket.id);

        if (created) void notifyTicketCreated(created as any).catch(() => {});

        if (created && input.source === "public") {
          void alertPublicEnquiryReceived(created as any).catch(() => {});
        }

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
      /** False when the caller sends its own, more specific notice to the customer. */
      notify?: boolean;
    } = {},
  ) {
    const ticket = await this.getById(ticketId);
    if (!ticket) return null;
    const from = ticket.status as TicketStatus;
    if (!isTicketStatus(to) || !canTransition(from, to)) return null;
    if (from === to && !opts.resolution) return ticket;

    const now = new Date();
    const patch: Record<string, unknown> = { status: to, updatedAt: now };
    if (to === "RESOLVED" || to === "REJECTED") {
      patch.resolvedAt = now;
      if (opts.resolution) patch.resolution = opts.resolution;
      if (opts.resolutionCode) patch.resolutionCode = opts.resolutionCode;
    }
    if (to === "RESOLVED") {
      if (opts.refundIssued !== undefined) patch.refundIssued = opts.refundIssued;
      if (opts.refundAmount !== undefined && opts.refundAmount !== null) {
        patch.refundAmount = String(opts.refundAmount);
      }
    }
    if (to === "CLOSED") patch.closedAt = now;
    // A finished case takes no more files from the customer.
    if (to === "RESOLVED" || to === "REJECTED" || to === "CLOSED") patch.customerUploadsOpen = false;
    if (to === "ESCALATED") {
      patch.escalatedAt = now;
      const raised = ticket.priority === "urgent" ? "urgent" : "high";
      patch.priority = raised;
      const tightened = deadlinesFor(raised, new Date(ticket.createdAt));
      patch.firstResponseDueAt = tightened.firstResponseDueAt;
      patch.resolutionDueAt = tightened.resolutionDueAt;
    }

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

    if (updated && opts.notify !== false) {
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
    channel?: EmailChannelMeta;
    /** False when the caller sends its own, more specific notice to the customer. */
    notify?: boolean;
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

    if (params.isInternalNote) return message;

    const now = new Date();
    const patch: Record<string, unknown> = { updatedAt: now };
    if (params.authorType === "customer") patch.lastCustomerReplyAt = now;
    if (params.authorType === "agent") patch.lastAgentReplyAt = now;
    if (params.authorType === "ai") patch.aiAssisted = true;

    const existing = await this.getById(params.ticketId);
    if (params.authorType === "agent" && existing && !existing.firstRespondedAt) {
      patch.firstRespondedAt = now;
    }

    await db.update(supportTickets).set(patch).where(eq(supportTickets.id, params.ticketId));

    if (existing && params.authorType === "agent" && params.notify !== false) {
      void notifyAgentReply(existing as any, params.body).catch(() => {});
    }

    const ticket = await this.getById(params.ticketId);
    if (ticket && params.authorType === "customer" && ticket.status === "ACTION_REQUIRED") {
      await this.transition(params.ticketId, "UNDER_REVIEW", {
        type: "system",
        name: "PulsePay",
      }, { detail: "Customer replied" });
    }

    return message;
  },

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

  /**
   * Give the case to an agent. `previousName` is set when someone else held it, so the timeline
   * says who it was taken from.
   */
  async assign(
    ticketId: number,
    adminId: string,
    actor: Actor,
    adminName: string,
    opts: { previousName?: string | null } = {},
  ) {
    const ticket = await this.getById(ticketId);
    if (!ticket) return null;
    const [updated] = await db
      .update(supportTickets)
      .set({ assignedToAdminId: adminId, assignedToName: adminName, assignedAt: new Date(), updatedAt: new Date() })
      .where(eq(supportTickets.id, ticketId))
      .returning();
    await recordEvent({
      ticketId,
      type: "assigned",
      actor,
      detail: opts.previousName ? `Taken over from ${opts.previousName} by ${adminName}` : `Assigned to ${adminName}`,
    });
    if (updated.status === "SUBMITTED" || updated.status === "RECEIVED") {
      return this.transition(ticketId, "UNDER_REVIEW", actor);
    }
    return updated;
  },

  /**
   * Pass a case on. With `to` it goes straight to that person; without, it returns to the
   * department's Unassigned queue. The handover note is staff-only.
   */
  async transfer(
    ticketId: number,
    actor: Actor,
    move: {
      department: string | null;
      departmentLabel: string;
      departmentChanged: boolean;
      to: { id: string; name: string } | null;
      note: string | null;
    },
  ) {
    const [updated] = await db
      .update(supportTickets)
      .set({
        department: move.department,
        assignedToAdminId: move.to?.id ?? null,
        assignedToName: move.to?.name ?? null,
        assignedAt: move.to ? new Date() : null,
        updatedAt: new Date(),
      })
      .where(eq(supportTickets.id, ticketId))
      .returning();
    if (!updated) return null;
    const where = move.to
      ? `${move.to.name}${move.departmentChanged ? ` in ${move.departmentLabel}` : ""}`
      : `the ${move.departmentLabel} queue`;
    await recordEvent({
      ticketId,
      type: move.departmentChanged ? "transferred_department" : "transferred",
      actor,
      detail: `Passed from ${actor.name} to ${where}${move.note ? `: ${move.note}` : ""}`,
    });
    if (move.note) {
      await this.addMessage({
        ticketId,
        authorType: "agent",
        authorId: actor.id ?? null,
        authorName: actor.name,
        body: `Handover to ${where}: ${move.note}`,
        isInternalNote: true,
      });
    }
    return updated;
  },

  /** Open or close the upload button on the customer's case screen. */
  async setCustomerUploads(ticketId: number, open: boolean, actor: Actor) {
    const [updated] = await db
      .update(supportTickets)
      // Closing locks uploads, so a new report's upload window does not reopen them.
      .set({ customerUploadsOpen: open, customerUploadsLocked: !open, updatedAt: new Date() })
      .where(eq(supportTickets.id, ticketId))
      .returning();
    if (!updated) return null;
    await recordEvent({
      ticketId,
      type: open ? "customer_uploads_opened" : "customer_uploads_closed",
      actor,
      detail: open ? "Customer can add files to this case" : "Customer file uploads closed",
    });
    return updated;
  },

  /** A file the customer sent because we asked. The case goes back to the agent's review. */
  async recordCustomerUpload(ticketId: number, actor: Actor, filename: string) {
    await recordEvent({ ticketId, type: "customer_upload", actor, detail: `Customer added ${filename}` });
    await db
      .update(supportTickets)
      .set({ lastCustomerReplyAt: new Date(), updatedAt: new Date() })
      .where(eq(supportTickets.id, ticketId));
    const ticket = await this.getById(ticketId);
    if (ticket?.status === "ACTION_REQUIRED") {
      await this.transition(ticketId, "UNDER_REVIEW", { type: "system", name: "PulsePay" }, { detail: "Customer sent a file" });
    }
  },

  /**
   * Ask the customer for something. One email carries the agent's own words and the case number,
   * and says whether they can add files in the app. The case moves to "Waiting for you".
   */
  async requestInformation(ticketId: number, actor: Actor, ask: string, allowUploads: boolean) {
    const ticket = await this.getById(ticketId);
    if (!ticket) return null;
    if (isSettled(ticket.status as TicketStatus)) return null;
    await this.addMessage({
      ticketId,
      authorType: "agent",
      authorId: actor.id ?? null,
      authorName: "PulsePay Support",
      body: ask,
      notify: false,
    });
    if (ticket.customerUploadsOpen !== allowUploads) await this.setCustomerUploads(ticketId, allowUploads, actor);
    const moved =
      ticket.status === "ACTION_REQUIRED"
        ? await this.getById(ticketId)
        : await this.transition(ticketId, "ACTION_REQUIRED", actor, { detail: "Information requested from customer", notify: false });
    if (!moved) return null;
    void notifyInformationRequested(moved as any, ask, { uploadsOpen: allowUploads }).catch(() => {});
    return moved;
  },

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

  async reopen(
    ticketId: number,
    actor: Actor,
    reason: string,
  ): Promise<{ ok: true; ticket: any } | { ok: false; code: "NOT_REOPENABLE" | "LIMIT_REACHED" }> {
    const ticket = await this.getById(ticketId);
    if (!ticket) return { ok: false, code: "NOT_REOPENABLE" };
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

  async adminList(params: {
    status?: TicketStatus[];
    assignedTo?: string;
    unassigned?: boolean;
    search?: string;
    limit?: number;
    scope?: DeskScope;
    department?: string;
  }) {
    const conditions: any[] = [];
    const scoped = scopeCondition(params.scope);
    if (scoped) conditions.push(scoped);
    if (params.department) {
      conditions.push(
        params.department === DEFAULT_DESK_DEPARTMENT
          ? or(isNull(supportTickets.department), eq(supportTickets.department, DEFAULT_DESK_DEPARTMENT))
          : eq(supportTickets.department, params.department),
      );
    }
    if (params.status?.length) conditions.push(inArray(supportTickets.status, params.status));
    if (params.assignedTo) conditions.push(eq(supportTickets.assignedToAdminId, params.assignedTo));
    if (params.unassigned) conditions.push(isNull(supportTickets.assignedToAdminId));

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

    // The queue is for choosing a case. What the customer wrote is read after taking it.
    return rows.map(({ ticket: { description: _description, ...ticket }, ...r }) => ({
      ...ticket,
      customerFacingStatus: customerFacingForTicket(ticket as any),
      customer: ticket.userId
        ? {
            name: [r.customerFirstName, r.customerLastName].filter(Boolean).join(" ").trim() || null,
            email: r.customerEmail,
            phone: r.customerPhone,
          }
        : {
            name: ticket.contactName,
            email: ticket.contactEmail,
            phone: ticket.contactPhone,
          },
    }));
  },

  async adminCounts(agentId?: string, scope?: DeskScope) {
    const scoped = scopeCondition(scope);
    const rows = await db
      .select({ status: supportTickets.status, count: sql<number>`count(*)::int` })
      .from(supportTickets)
      .where(scoped)
      .groupBy(supportTickets.status);
    const byStatus = Object.fromEntries(rows.map((r) => [r.status, r.count]));
    const open = OPEN_STATUSES.reduce((sum, s) => sum + (byStatus[s] ?? 0), 0);
    // The two views an agent starts their day with: what nobody has picked up, and what is theirs.
    const [held] = await db
      .select({
        unassigned: sql<number>`count(*) filter (where ${supportTickets.assignedToAdminId} is null)::int`,
        mine: agentId
          ? sql<number>`count(*) filter (where ${supportTickets.assignedToAdminId} = ${agentId})::int`
          : sql<number>`0`,
      })
      .from(supportTickets)
      .where(scoped ? and(scoped, inArray(supportTickets.status, [...OPEN_STATUSES])) : inArray(supportTickets.status, [...OPEN_STATUSES]));
    return { byStatus, open, unassigned: held?.unassigned ?? 0, mine: held?.mine ?? 0 };
  },

  isSensitive(ticket: { category: string; issueType: string }) {
    return isSensitiveIssue(ticket.category, ticket.issueType);
  },
};
