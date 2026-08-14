import type { Express, RequestHandler } from "express";
import { and, eq } from "drizzle-orm";

import { AIService } from "../ai/index.js";
import { db } from "../db.js";
import { supportTickets, users } from "@workspace/db";
import { TicketService, type Actor } from "./TicketService.js";
import { normaliseTicketReference } from "./reference.js";
import {
  allowedTransitions,
  customerFacing,
  CUSTOMER_JOURNEY,
  isTicketStatus,
  MAX_REOPENS,
  TICKET_STATUSES,
  type TicketStatus,
} from "./status.js";
import { findCategory, findIssue, SUPPORT_CATEGORIES } from "./taxonomy.js";

/**
 * Support case routes: customer, public and admin.
 *
 * Registered from routes.ts as one unit so the whole support surface has a single
 * home. The old support endpoints (/api/support, /api/support/public-ticket,
 * /api/support/guest, /api/disputes and the chat-room family) are superseded by
 * these — see SUPPORT_MIGRATION notes in routes.ts for which were kept as
 * compatibility shims and why.
 */

interface Deps {
  isAuthenticated: RequestHandler;
  isAdminMiddleware: RequestHandler;
  checkSuspension: RequestHandler;
  getUserId: (req: any) => string;
  /** Matches the auditLog helper in routes.ts: (req, action, targetType, targetId, details). */
  auditLog: (req: any, action: string, targetType: string, targetId: string, details: unknown) => Promise<void> | void;
}

/** The customer's own view of a ticket. Internal fields never cross this line. */
function toCustomerTicket(ticket: any) {
  const facing = customerFacing(ticket.status as TicketStatus);
  return {
    reference: ticket.reference,
    subject: ticket.subject,
    category: ticket.category,
    categoryLabel: findCategory(ticket.category)?.label ?? ticket.category,
    issueType: ticket.issueType,
    issueLabel: findIssue(ticket.category, ticket.issueType)?.label ?? ticket.issueType,
    description: ticket.description,
    status: facing.step,
    statusLabel: facing.label,
    statusHelp: facing.help,
    journey: CUSTOMER_JOURNEY,
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
    resolution: ticket.resolution,
    resolvedAt: ticket.resolvedAt,
    closedAt: ticket.closedAt,
    canReopen: ticket.status === "RESOLVED" && ticket.reopenCount < MAX_REOPENS,
    reopensRemaining: Math.max(0, MAX_REOPENS - ticket.reopenCount),
    /*
     * The assistant is offered only while the case is live. Inviting a customer
     * to chat about a closed case sets up a conversation nobody is going to
     * answer.
     */
    assistantAvailable: !["RESOLVED", "CLOSED"].includes(ticket.status),
    transaction: ticket.transactionReference
      ? {
          reference: ticket.transactionReference,
          type: ticket.transactionType,
          amount: ticket.transactionAmount,
          status: ticket.transactionStatus,
          date: ticket.transactionDate,
          counterparty: ticket.transactionCounterparty,
        }
      : null,
  };
}

function actorFromUser(user: any, fallbackName = "Customer"): Actor {
  const name = [user?.firstName, user?.lastName].filter(Boolean).join(" ").trim();
  return { type: "customer", id: user?.id ?? null, name: name || user?.email || fallbackName };
}

export function registerSupportRoutes(app: Express, deps: Deps): void {
  const { isAuthenticated, isAdminMiddleware, checkSuspension, getUserId, auditLog } = deps;

  /** Resolve a ticket the caller owns, or answer for us. */
  async function loadOwnTicket(req: any, res: any) {
    const reference = normaliseTicketReference(req.params.reference);
    if (!reference) {
      res.status(400).json({ message: "Invalid ticket reference" });
      return null;
    }
    const userId = getUserId(req);
    const [ticket] = await db
      .select()
      .from(supportTickets)
      .where(and(eq(supportTickets.reference, reference), eq(supportTickets.userId, userId)));
    if (!ticket) {
      // 404 rather than 403: confirming that a reference exists but belongs to
      // someone else is a way to enumerate other people's cases.
      res.status(404).json({ message: "Ticket not found" });
      return null;
    }
    return ticket;
  }

  // ── Taxonomy ────────────────────────────────────────────────────────────
  // Served from the server so the form cannot offer a category the backend does
  // not know, and so adding one does not need a frontend release.
  app.get("/api/support/categories", (_req, res) => {
    res.json({ categories: SUPPORT_CATEGORIES });
  });

  // ── Public complaint (landing page) ─────────────────────────────────────
  /*
   * Deliberately not the authenticated experience. A visitor who cannot log in
   * needs a way to reach a human, but giving the public an AI assistant with no
   * identity attached invites abuse and can say nothing useful about an account
   * it cannot see. This produces a real case in the same queue, marked as coming
   * from the public site.
   */
  app.post("/api/support/contact", async (req, res) => {
    try {
      const { name, email, phone, category, issueType, subject, message, reference } = req.body ?? {};
      if (!name?.trim() || !email?.trim() || !message?.trim()) {
        res.status(400).json({ message: "Name, email and message are required" });
        return;
      }
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(email).trim())) {
        res.status(400).json({ message: "Enter a valid email address" });
        return;
      }

      const categoryId = findCategory(String(category ?? "")) ? String(category) : "other";
      const issueId = findIssue(categoryId, String(issueType ?? "")) ? String(issueType) : "question";

      const description = reference?.trim()
        ? `${String(message).trim()}\n\nReference supplied by sender: ${String(reference).trim()}`
        : String(message).trim();

      const ticket = await TicketService.create(
        {
          userId: null,
          source: "public",
          category: categoryId,
          issueType: issueId,
          subject: subject?.trim() || undefined,
          description,
          contact: {
            name: String(name).trim(),
            email: String(email).trim().toLowerCase(),
            phone: phone?.trim() || undefined,
          },
        },
        { type: "customer", name: String(name).trim() },
      );

      res.status(201).json({
        reference: ticket!.reference,
        message:
          "Thank you. Your message has been received and our support team will respond by email.",
      });
    } catch (e: any) {
      console.error("[Support] public contact failed:", e?.message);
      res.status(500).json({ message: "Could not submit your message. Please try again." });
    }
  });

  // ── Customer: create ────────────────────────────────────────────────────
  app.post("/api/support/tickets", isAuthenticated, checkSuspension, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      const { category, issueType, subject, description, transactionId } = req.body ?? {};

      if (!findCategory(String(category ?? ""))) {
        res.status(400).json({ message: "Choose a category" });
        return;
      }
      if (!findIssue(String(category), String(issueType ?? ""))) {
        res.status(400).json({ message: "Choose what went wrong" });
        return;
      }
      if (!description?.trim() || String(description).trim().length < 10) {
        res.status(400).json({ message: "Please describe the issue in a little more detail" });
        return;
      }

      const parsedTransactionId = Number(transactionId);
      const ticket = await TicketService.create(
        {
          userId,
          source: Number.isFinite(parsedTransactionId) && parsedTransactionId > 0 ? "transaction" : "app",
          category: String(category),
          issueType: String(issueType),
          subject: subject?.trim() || undefined,
          description: String(description).trim(),
          transactionId: Number.isFinite(parsedTransactionId) ? parsedTransactionId : null,
        },
        actorFromUser(user),
      );

      /*
       * Sensitive cases start with a human rather than the assistant. The
       * assistant cannot move money, reverse a charge or unlock an account, so
       * putting it in front of a fraud report only delays the person who can.
       */
      if (TicketService.isSensitive({ category: String(category), issueType: String(issueType) })) {
        await TicketService.escalate(
          ticket!.id,
          { type: "system", name: "PulsePay" },
          "Automatically routed to an agent: sensitive case type",
        );
      }

      const fresh = await TicketService.getById(ticket!.id);
      res.status(201).json(toCustomerTicket(fresh));
    } catch (e: any) {
      console.error("[Support] ticket creation failed:", e?.message);
      res.status(500).json({ message: "Could not create your ticket. Please try again." });
    }
  });

  // ── Customer: list ──────────────────────────────────────────────────────
  app.get("/api/support/tickets", isAuthenticated, async (req: any, res) => {
    try {
      const tickets = await TicketService.listForCustomer(getUserId(req));
      res.json({ tickets: tickets.map(toCustomerTicket) });
    } catch (e: any) {
      console.error("[Support] ticket list failed:", e?.message);
      res.status(500).json({ message: "Could not load your tickets" });
    }
  });

  // ── Customer: one ticket, with thread and timeline ──────────────────────
  app.get("/api/support/tickets/:reference", isAuthenticated, async (req: any, res) => {
    const ticket = await loadOwnTicket(req, res);
    if (!ticket) return;
    const [messages, events] = await Promise.all([
      TicketService.messages(ticket.id, { includeInternal: false }),
      TicketService.events(ticket.id),
    ]);
    res.json({
      ...toCustomerTicket(ticket),
      messages: messages.map((m) => ({
        id: m.id,
        author: m.authorType,
        authorName: m.authorName,
        body: m.body,
        createdAt: m.createdAt,
      })),
      timeline: events
        // Provenance rows from the consolidation migration are bookkeeping, not
        // something a customer should read.
        .filter((e) => e.type !== "migrated")
        .map((e) => ({
          type: e.type,
          status: e.toStatus ? customerFacing(e.toStatus as TicketStatus).label : null,
          detail: e.detail,
          createdAt: e.createdAt,
        })),
    });
  });

  // ── Customer: reply ─────────────────────────────────────────────────────
  app.post("/api/support/tickets/:reference/messages", isAuthenticated, checkSuspension, async (req: any, res) => {
    const ticket = await loadOwnTicket(req, res);
    if (!ticket) return;
    const body = String(req.body?.body ?? "").trim();
    if (!body) {
      res.status(400).json({ message: "Write a message first" });
      return;
    }
    if (ticket.status === "CLOSED") {
      res.status(409).json({
        code: "TICKET_CLOSED",
        message: "This case is closed. Please open a new ticket and we'll pick it up there.",
      });
      return;
    }
    const [user] = await db.select().from(users).where(eq(users.id, ticket.userId!));
    await TicketService.addMessage({
      ticketId: ticket.id,
      authorType: "customer",
      authorId: ticket.userId,
      authorName: actorFromUser(user).name,
      body,
    });
    const fresh = await TicketService.getById(ticket.id);
    res.json(toCustomerTicket(fresh));
  });

  // ── Customer: ask PulseAssist about this case ──────────────────────────
  app.post("/api/support/tickets/:reference/assist", isAuthenticated, checkSuspension, async (req: any, res) => {
    const ticket = await loadOwnTicket(req, res);
    if (!ticket) return;
    const message = String(req.body?.message ?? "").trim();
    if (!message) {
      res.status(400).json({ message: "Ask a question first" });
      return;
    }
    if (["RESOLVED", "CLOSED"].includes(ticket.status)) {
      res.status(409).json({
        code: "TICKET_NOT_ACTIVE",
        message: "This case is no longer active. Reopen it if you still need help.",
      });
      return;
    }

    const [user] = await db.select().from(users).where(eq(users.id, ticket.userId!));
    const history = await TicketService.messages(ticket.id, { includeInternal: false });

    // The customer's question is part of the case record, not a side channel.
    await TicketService.addMessage({
      ticketId: ticket.id,
      authorType: "customer",
      authorId: ticket.userId,
      authorName: actorFromUser(user).name,
      body: message,
    });

    const result = await AIService.assistWithTicket({
      message,
      ticket: {
        reference: ticket.reference,
        category: findCategory(ticket.category)?.label ?? ticket.category,
        issueType: findIssue(ticket.category, ticket.issueType)?.label ?? ticket.issueType,
        subject: ticket.subject,
        description: ticket.description,
        status: customerFacing(ticket.status as TicketStatus).label,
        createdAt: ticket.createdAt.toISOString().slice(0, 10),
        transaction: ticket.transactionReference
          ? {
              reference: ticket.transactionReference,
              type: ticket.transactionType,
              amount: ticket.transactionAmount,
              status: ticket.transactionStatus,
              date: ticket.transactionDate ? ticket.transactionDate.toISOString().slice(0, 10) : null,
              counterparty: ticket.transactionCounterparty,
              providerReference: ticket.transactionProviderRef,
            }
          : null,
        history: history.map((m) => ({
          author: m.authorType as "customer" | "agent" | "ai" | "system",
          body: m.body,
        })),
      },
    });

    await TicketService.addMessage({
      ticketId: ticket.id,
      authorType: "ai",
      authorName: "PulseAssist",
      body: result.reply,
    });

    // The assistant asked for a human, so hand the case over rather than leaving
    // the customer to press the button themselves.
    if (result.handover) {
      await TicketService.escalate(
        ticket.id,
        { type: "ai", name: "PulseAssist" },
        "PulseAssist determined this case needs an agent",
      );
    }

    const fresh = await TicketService.getById(ticket.id);
    res.json({
      reply: result.reply,
      degraded: result.degraded,
      ...(result.degraded ? { reason: result.reason } : {}),
      escalated: result.handover,
      ticket: toCustomerTicket(fresh),
    });
  });

  // ── Customer: ask for a human ──────────────────────────────────────────
  app.post("/api/support/tickets/:reference/escalate", isAuthenticated, checkSuspension, async (req: any, res) => {
    const ticket = await loadOwnTicket(req, res);
    if (!ticket) return;
    const updated = await TicketService.escalate(
      ticket.id,
      { type: "customer", id: ticket.userId, name: "Customer" },
      "Customer requested human support",
    );
    if (!updated) {
      res.status(409).json({ message: "This case can no longer be escalated." });
      return;
    }
    res.json(toCustomerTicket(updated));
  });

  // ── Customer: confirm resolution / reopen ──────────────────────────────
  app.post("/api/support/tickets/:reference/confirm", isAuthenticated, async (req: any, res) => {
    const ticket = await loadOwnTicket(req, res);
    if (!ticket) return;
    const updated = await TicketService.confirmResolution(ticket.id, {
      type: "customer",
      id: ticket.userId,
      name: "Customer",
    });
    if (!updated) {
      res.status(409).json({ message: "Only a resolved case can be confirmed." });
      return;
    }
    res.json(toCustomerTicket(updated));
  });

  app.post("/api/support/tickets/:reference/reopen", isAuthenticated, checkSuspension, async (req: any, res) => {
    const ticket = await loadOwnTicket(req, res);
    if (!ticket) return;
    const reason = String(req.body?.reason ?? "").trim();
    if (!reason) {
      res.status(400).json({ message: "Tell us what is still wrong" });
      return;
    }
    const [user] = await db.select().from(users).where(eq(users.id, ticket.userId!));
    const result = await TicketService.reopen(ticket.id, actorFromUser(user), reason);
    if (!result.ok) {
      res.status(409).json({
        code: result.code,
        message:
          result.code === "LIMIT_REACHED"
            ? `This case has already been reopened ${MAX_REOPENS} times. Please create a new ticket and we'll take a fresh look.`
            : "Only a resolved case can be reopened.",
      });
      return;
    }
    res.json(toCustomerTicket(result.ticket));
  });

  // ══ ADMIN ═══════════════════════════════════════════════════════════════

  /** One queue for every case, whatever it was raised through. */
  app.get("/api/admin/support/tickets", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    try {
      const statusParam = String(req.query.status ?? "").trim();
      const filter = String(req.query.filter ?? "").trim();
      let statuses: TicketStatus[] | undefined;

      if (statusParam) {
        statuses = statusParam
          .split(",")
          .map((s) => s.trim().toUpperCase())
          .filter(isTicketStatus) as TicketStatus[];
      } else if (filter === "open") {
        statuses = ["SUBMITTED", "RECEIVED", "UNDER_REVIEW", "ACTION_REQUIRED", "ESCALATED"];
      } else if (filter === "waiting_customer") {
        statuses = ["ACTION_REQUIRED"];
      } else if (filter === "escalated") {
        statuses = ["ESCALATED"];
      }

      const tickets = await TicketService.adminList({
        status: statuses,
        assignedTo: filter === "mine" ? getUserId(req) : undefined,
        search: String(req.query.search ?? ""),
        limit: Math.min(Number(req.query.limit) || 100, 200),
      });
      res.json({ tickets, counts: await TicketService.adminCounts() });
    } catch (e: any) {
      console.error("[Support] admin list failed:", e?.message);
      res.status(500).json({ message: "Could not load the support queue" });
    }
  });

  app.get("/api/admin/support/tickets/:reference", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    const reference = normaliseTicketReference(req.params.reference);
    if (!reference) {
      res.status(400).json({ message: "Invalid reference" });
      return;
    }
    const ticket = await TicketService.getByReference(reference);
    if (!ticket) {
      res.status(404).json({ message: "Ticket not found" });
      return;
    }
    const [messages, events] = await Promise.all([
      // Staff see internal notes; the customer endpoint filters them out.
      TicketService.messages(ticket.id, { includeInternal: true }),
      TicketService.events(ticket.id),
    ]);
    const [customer] = ticket.userId
      ? await db.select().from(users).where(eq(users.id, ticket.userId))
      : [null];

    res.json({
      ticket: {
        ...ticket,
        customerFacingStatus: customerFacing(ticket.status as TicketStatus),
        allowedTransitions: allowedTransitions(ticket.status as TicketStatus),
      },
      customer: customer
        ? {
            id: customer.id,
            name: [customer.firstName, customer.lastName].filter(Boolean).join(" ").trim(),
            email: customer.email,
            phone: customer.phone,
            kycTier: customer.kycTier,
          }
        : { name: ticket.contactName, email: ticket.contactEmail, phone: ticket.contactPhone },
      messages,
      timeline: events,
    });
  });

  /** Agent reply, or an internal note that the customer never sees. */
  app.post("/api/admin/support/tickets/:reference/messages", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    const reference = normaliseTicketReference(req.params.reference);
    const ticket = reference ? await TicketService.getByReference(reference) : null;
    if (!ticket) {
      res.status(404).json({ message: "Ticket not found" });
      return;
    }
    const body = String(req.body?.body ?? "").trim();
    if (!body) {
      res.status(400).json({ message: "Write a message first" });
      return;
    }
    const isInternalNote = req.body?.internal === true;
    const adminId = getUserId(req);
    const [admin] = await db.select().from(users).where(eq(users.id, adminId));
    const adminName = [admin?.firstName, admin?.lastName].filter(Boolean).join(" ").trim() || "PulsePay Support";

    await TicketService.addMessage({
      ticketId: ticket.id,
      authorType: "agent",
      authorId: adminId,
      // Customers see the team, not an individual's name — support staff should
      // not be personally identifiable to the public.
      authorName: isInternalNote ? adminName : "PulsePay Support",
      body,
      isInternalNote,
    });

    /*
     * A reply that asks the customer for something should stop the case sitting
     * in the review queue as though we were still working it. The agent opts in,
     * because only they know whether they asked a question.
     */
    if (!isInternalNote && req.body?.requestInformation === true) {
      await TicketService.transition(ticket.id, "ACTION_REQUIRED", {
        type: "agent",
        id: adminId,
        name: adminName,
      }, { detail: "Information requested from customer" });
    }

    await auditLog(req, isInternalNote ? "SUPPORT_INTERNAL_NOTE" : "SUPPORT_REPLY", "support_ticket", ticket.reference, {
      reference: ticket.reference,
    });
    res.json({ ok: true, ticket: await TicketService.getById(ticket.id) });
  });

  app.patch("/api/admin/support/tickets/:reference/status", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    const reference = normaliseTicketReference(req.params.reference);
    const ticket = reference ? await TicketService.getByReference(reference) : null;
    if (!ticket) {
      res.status(404).json({ message: "Ticket not found" });
      return;
    }
    const to = String(req.body?.status ?? "").toUpperCase();
    if (!isTicketStatus(to)) {
      res.status(400).json({ message: `Unknown status. Valid: ${TICKET_STATUSES.join(", ")}` });
      return;
    }
    const resolution = String(req.body?.resolution ?? "").trim();
    if (to === "RESOLVED" && !resolution) {
      // A resolution with no explanation is the commonest complaint about bank
      // support: the case closes and the customer never learns what happened.
      res.status(400).json({ message: "Explain the resolution — the customer will see this." });
      return;
    }

    const adminId = getUserId(req);
    const [admin] = await db.select().from(users).where(eq(users.id, adminId));
    const adminName = [admin?.firstName, admin?.lastName].filter(Boolean).join(" ").trim() || "PulsePay Support";

    const updated = await TicketService.transition(
      ticket.id,
      to,
      { type: "agent", id: adminId, name: adminName },
      { resolution: resolution || undefined },
    );
    if (!updated) {
      res.status(409).json({
        code: "ILLEGAL_TRANSITION",
        message: `Cannot move a ${ticket.status} case to ${to}.`,
        allowed: allowedTransitions(ticket.status as TicketStatus),
      });
      return;
    }

    if (to === "RESOLVED") {
      await TicketService.addMessage({
        ticketId: ticket.id,
        authorType: "agent",
        authorId: adminId,
        authorName: "PulsePay Support",
        body: resolution,
      });
    }

    await auditLog(req, `SUPPORT_STATUS_${to}`, "support_ticket", ticket.reference, {
      from: ticket.status,
      to,
    });
    res.json({ ok: true, ticket: updated });
  });

  app.post("/api/admin/support/tickets/:reference/assign", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    const reference = normaliseTicketReference(req.params.reference);
    const ticket = reference ? await TicketService.getByReference(reference) : null;
    if (!ticket) {
      res.status(404).json({ message: "Ticket not found" });
      return;
    }
    // Default to self-assignment: "take this case" is the action agents perform
    // dozens of times a day.
    const targetId = String(req.body?.adminId ?? getUserId(req));
    const [target] = await db.select().from(users).where(eq(users.id, targetId));
    if (!target || !(target.isAdmin || target.isSupportAdmin || target.isSuperAdmin)) {
      res.status(400).json({ message: "That user is not a support agent" });
      return;
    }
    const actorId = getUserId(req);
    const [actor] = await db.select().from(users).where(eq(users.id, actorId));
    const updated = await TicketService.assign(
      ticket.id,
      targetId,
      {
        type: "agent",
        id: actorId,
        name: [actor?.firstName, actor?.lastName].filter(Boolean).join(" ").trim() || "PulsePay Support",
      },
      [target.firstName, target.lastName].filter(Boolean).join(" ").trim() || target.email || targetId,
    );
    await auditLog(req, "SUPPORT_ASSIGN", "support_ticket", ticket.reference, { assignedTo: targetId });
    res.json({ ok: true, ticket: updated });
  });

  /** Associate a public complaint with a customer account. */
  app.post("/api/admin/support/tickets/:reference/link-customer", isAuthenticated, isAdminMiddleware, async (req: any, res) => {
    const reference = normaliseTicketReference(req.params.reference);
    const ticket = reference ? await TicketService.getByReference(reference) : null;
    if (!ticket) {
      res.status(404).json({ message: "Ticket not found" });
      return;
    }
    if (ticket.userId) {
      res.status(409).json({ message: "This ticket is already linked to a customer" });
      return;
    }
    const userId = String(req.body?.userId ?? "").trim();
    const [customer] = await db.select().from(users).where(eq(users.id, userId));
    if (!customer) {
      res.status(404).json({ message: "Customer not found" });
      return;
    }
    const [updated] = await db
      .update(supportTickets)
      .set({ userId: customer.id, updatedAt: new Date() })
      .where(eq(supportTickets.id, ticket.id))
      .returning();
    await auditLog(req, "SUPPORT_LINK_CUSTOMER", "support_ticket", ticket.reference, { userId });
    res.json({ ok: true, ticket: updated });
  });
}
