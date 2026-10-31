import type { Express, RequestHandler } from "express";
import { and, eq, notInArray, sql } from "drizzle-orm";

import { AIService } from "../ai/index.js";
import { attributeLedgerRow } from "../admin/attributeLedger.js";
import { db, executeRows } from "../db.js";
import {
  bankTransfers,
  staffAccounts,
  supportTicketAttachments,
  supportTicketUploads,
  supportTickets,
  transactions,
  users,
} from "@workspace/db";
import { getStaffAccountById } from "../staff/staffAccounts.js";
import {
  DEFAULT_DESK_DEPARTMENT,
  departmentLabel,
  DESK_DEPARTMENTS,
  deskScope,
  isDeskDepartment,
  isSuperAdminAgent,
  servesDepartment,
  type DeskAgent,
} from "./departments.js";
import { normaliseRoles } from "../staff/staffPermissions.js";
import { kycUpload } from "../kyc.js";
import { StorageService } from "../documentStorage/StorageService.js";
import { contentTypeForFormat, sniffDocumentFormat, validateDocumentBytes } from "../documentBytes.js";
import { isPublicReference, transferProviderReference } from "../transfers/publicReference.js";
import { activeEmailProviderName, inboundEmailEnabled } from "../email/send.js";
import { activeEmailProvider } from "../email/registry.js";
import { TicketService, type Actor } from "./TicketService.js";
import { registerLiveChatRoutes } from "./liveChat/routes.js";
import { customerTriage } from "./liveChat/triage.js";
import { customerStateContract } from "./liveChat/contract.js";
import { processSupportTurn } from "./liveChat/workflow.js";
import { drainSupportNotificationIntents } from "./liveChat/notificationWorker.js";
import * as liveChat from "./liveChat/store.js";
import { normaliseTicketReference } from "./reference.js";
import { parseCustomerTransactionReference } from "./customerReference.js";
import { displayReferenceFromUuid } from "../transactions/displayReference.js";
import {
  allowedTransitions,
  customerFacing,
  customerFacingForTicket,
  CUSTOMER_JOURNEY,
  isTicketStatus,
  MAX_REOPENS,
  OPEN_STATUSES,
  TICKET_STATUSES,
  type TicketStatus,
} from "./status.js";
import { findCategory, findIssue, SUPPORT_CATEGORIES } from "./taxonomy.js";
import { customerCaseAgeMessage, evaluateSla, isTicketPriority, slaFor, TICKET_PRIORITIES } from "./sla.js";
import { findResolutionOutcome, listResolutionOutcomes } from "./resolution.js";
import { premiumVipGrantFrom } from "../limits.js";
import { publicSupportLimiter, supportChatLimiter } from "../security";
import { internalError } from "../http-errors";
import { findCuratedAnswers, recordCuratedUse } from "./kbLookup.js";
import { registerSupportAiRoutes } from "./aiCentreRoutes.js";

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
  /**
   * The Support Admin gate, for the live chat agent endpoints.
   *
   * Passed in rather than rebuilt here, for the same reason every other gate is: a second
   * implementation of an authorization check is the shape of bug `requireAdminRole` was consolidated
   * to prevent.
   */
  isSupportAdmin: RequestHandler;
  checkSuspension: RequestHandler;
  getUserId: (req: any) => string;
  /** Matches the auditLog helper in routes.ts: (req, action, targetType, targetId, details). */
  auditLog: (req: any, action: string, targetType: string, targetId: string, details: unknown) => Promise<void> | void;
}

// Photos are chosen on the report form and uploaded straight after the case is created. After that
// the customer can only add files when an agent opens uploads on the case.
const UPLOAD_WINDOW_MS = 30 * 60 * 1000;

/** Whether the customer may add a file to their case right now. */
export function customerCanUpload(ticket: {
  createdAt: Date | string;
  customerUploadsOpen?: boolean | null;
  customerUploadsLocked?: boolean | null;
  status: string;
}) {
  // A finished case takes no more files. Reopening it puts it back under review.
  if (ticket.status === "RESOLVED" || ticket.status === "REJECTED" || ticket.status === "CLOSED") return false;
  if (ticket.customerUploadsOpen) return true;
  // An agent closed uploads. That holds even inside the window after a new report.
  if (ticket.customerUploadsLocked) return false;
  const createdAt = new Date(ticket.createdAt).getTime();
  return Number.isFinite(createdAt) && Date.now() - createdAt <= UPLOAD_WINDOW_MS;
}

/** Console roles that can take and work support cases. */
export function rolesHandleCases(roles: readonly string[]): boolean {
  return roles.includes("support") || roles.includes("super_admin");
}

/** The customer's own view of a ticket. Internal fields never cross this line. */
async function toCustomerTicket(ticket: any) {
  let livePublicReference: string | null = null;
  if (ticket.transactionId) {
    const rows = await db.execute(sql`
      SELECT bt.public_reference AS "publicReference"
        FROM transactions t
        JOIN bank_transfers bt
          ON t.gateway_transaction_reference ~ '^PP-XFER-[0-9]+$'
         AND bt.id = regexp_replace(t.gateway_transaction_reference, '^PP-XFER-', '')::int
       WHERE t.id = ${ticket.transactionId}
         AND t.type = 'bank_transfer'
       LIMIT 1
    `);
    livePublicReference =
      ((rows.rows as Array<{ publicReference: string | null }>) ?? [])[0]?.publicReference ?? null;
  }
  // Ticket-aware: closes the CLOSED resolved-vs-declined ambiguity and applies the
  // deliberately-neutral wording a fraud/unauthorised report gets while open. Still
  // a pure projection of stored state (status + resolutionCode + category), never a
  // manually-maintained display flag.
  const facing = customerFacingForTicket(ticket);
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
    // A resolved case or a declined one can be pushed back on, up to the limit.
    canReopen:
      (ticket.status === "RESOLVED" || ticket.status === "REJECTED") &&
      ticket.reopenCount < MAX_REOPENS,
    reopensRemaining: Math.max(0, MAX_REOPENS - ticket.reopenCount),
    // True on a new report, and later only while an agent has opened uploads to ask for a file.
    canAddAttachments: customerCanUpload(ticket),
    /*
     * ── THE TWO FLAGS THE SCREEN COULD NOT DERIVE ───────────────────────────
     *
     * `status` here is the CUSTOMER-FACING step, and `customerFacingForTicket` maps the internal
     * `CLOSED` onto the step `resolved`. That is right for presentation and it made two distinct
     * states indistinguishable to the client, which produced the reported screen:
     *
     *   · a CLOSED case still rendered the primary button "This is resolved", because the screen
     *     tested `status === 'resolved'`. Pressing it got a 409 — `confirmResolution` accepts only an
     *     internal `RESOLVED` — so the one prominent action on a finished case was guaranteed to fail;
     *   · and the "reopened the maximum number of times" sentence fired for ANY closed case, because
     *     `canReopen` is false for `CLOSED` whatever the count. A case closed on the first pass was
     *     told it had been reopened twice.
     *
     * So both facts are now sent explicitly rather than guessed from a presentation value:
     *
     *   `canConfirm`  — an internal RESOLVED awaiting the customer's confirmation. The ONLY state in
     *                   which "This is resolved" can succeed, so it is the only state that shows it.
     *   `isClosed`    — terminal. Nothing to confirm, nothing to reopen; the screen offers a new
     *                   ticket instead of controls that cannot work.
     *
     * `reopenLimitReached` is separate from `isClosed` for the same reason: "you have used your
     * reopens" and "this case is finished" are different sentences and the customer deserves the one
     * that is true.
     */
    canConfirm: ticket.status === "RESOLVED",
    isClosed: ticket.status === "CLOSED",
    /*
     * Whether the satisfaction question has been answered, so the screen asks once and then stops.
     * The ANSWER is deliberately not sent back: re-rendering "you said this was not resolved" on a
     * case the customer is still waiting on adds nothing they do not know and reads as an argument.
     */
    satisfactionAnswered: ticket.satisfactionAt != null,
    reopenLimitReached:
      (ticket.status === "RESOLVED" || ticket.status === "REJECTED") &&
      ticket.reopenCount >= MAX_REOPENS,
    /*
     * What the customer is told about timing.
     *
     * There was no response commitment shown anywhere, so "when will someone look
     * at this" had no answer in the product and customers chased instead. The
     * target quoted here is the same number the SLA is measured against, so the
     * promise and the measurement cannot drift.
     *
     * Deliberately NOT exposing the raw deadline, the breach flag or the internal
     * priority: a customer seeing "SLA breached" tends to complain about the
     * complaint, and the honest wording in `customerCaseAgeMessage` is more useful to
     * them than a red badge.
     */
    responseTarget: slaFor(ticket.priority).label,
    timingMessage: customerCaseAgeMessage(ticket),
    /*
     * The outcome, in structured form. Only exposed once resolved, and only the
     * customer-meaningful parts — whether they were refunded and how much. The
     * internal `upheld` judgement stays internal.
     */
    outcome:
      ticket.status === "RESOLVED" || ticket.status === "CLOSED"
        ? {
            code: ticket.resolutionCode ?? null,
            label: findResolutionOutcome(ticket.resolutionCode)?.label ?? null,
            refundIssued: !!ticket.refundIssued,
            refundAmount: ticket.refundAmount === null || ticket.refundAmount === undefined
              ? null
              : Number(ticket.refundAmount),
          }
        : null,
    /*
     * `assistantAvailable` was here and is gone.
     *
     * It told the client to render an "Ask PulsePay Support" box and a "Talk to a human"
     * button on the case. The box posted to /api/support/tickets/:reference/assist, which this
     * server hard-disabled with HTTP 410 — so the flag advertised a feature that could only
     * fail, on the screen a customer opens when a transfer has already gone wrong. The button
     * asked for the human every case already gets: creation routes every ticket to an agent.
     *
     * Removed from the DTO rather than just from the screens, so no client can render it again
     * by reading a field the server still sends.
     */
    transaction: ticket.transactionReference
      ? {
          /*
           * ── A REFERENCE A CUSTOMER CAN READ OUT ─────────────────────────────
           *
           * This sent `wallet_transaction_reference` — a `gen_random_uuid()` — so the case screen
           * showed `xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx` under "Reference", wrapping onto two lines,
           * directly beneath a header reading "Case PP-541461". The screen taught the customer that
           * PulsePay references look like `PP-######` and then showed them 36 characters of hex for
           * the transaction the case is actually about.
           *
           * `REF-PP-<id>` follows the house style already used everywhere else (`PP-XFER-<id>`,
           * `9P<kind><id>`, the `PP-######` case reference): short, prefixed, uppercase, and speakable
           * down a phone line. See `customerReference.ts`, including why the `REF-` is mandatory.
           *
           * The UUID is still sent, as `internalReference`. Older receipts, emails and screenshots
           * carry it, `findTransactionByReference` still accepts it, and support still needs to be
           * able to match on it — this is a display format layered over the same row, not a migration.
           * `null` when the id is missing, so a legacy snapshot degrades to showing the UUID rather
           * than showing nothing.
           */
          reference:
            livePublicReference ??
            (isPublicReference(ticket.transactionReference)
              ? ticket.transactionReference
              : displayReferenceFromUuid(ticket.transactionReference) ?? ticket.transactionReference),
          internalReference: ticket.transactionReference,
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
  const { isAuthenticated, isAdminMiddleware, isSupportAdmin, checkSuspension, getUserId, auditLog } =
    deps;

  /*
   * The AI support centre — the trainable answer corpus and the human-handoff queue — is
   * registered from its own module.
   *
   * Kept apart from the case routes above because they are separate products and conflating
   * them is the confusion this was built to remove: a case is a record you follow, the
   * assistant is a conversation that can hand you to a person. See support/aiCentreRoutes.ts.
   */
  registerSupportAiRoutes(app, { isAuthenticated, isAdminMiddleware, getUserId });

  /*
   * The live conversation: sessions a customer can come back to, and a human who takes over inside
   * the same thread.
   *
   * Separate from the case routes above and from the knowledge base beside them, because it is a
   * third thing again: a CASE is a record you follow, the KB is what the assistant knows, and this
   * is a conversation. Conflating the first and the third is what produced a live chat that told the
   * customer to reply to an email.
   */
  // Any signed-in staff member reaches the live desk; which chats they see and can open is decided
  // per chat by department (support/departments.ts). A chat passed to Compliance has to be
  // reachable by Compliance staff who do not hold the Support role.
  registerLiveChatRoutes(app, { isAuthenticated, isSupportAdmin: isAdminMiddleware, getUserId, auditLog });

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

  /*
   * ── WHO IS WORKING A CASE ─────────────────────────────────────────────────
   *
   * Console agents sign in with staff accounts, so the actor comes from `req.staff`. Looking the id
   * up in `users` (as the old assign route did) finds nothing and was the cause of "That user is
   * not a support agent". The `users` fallback stays for older harnesses that have no staff session.
   *
   * A case is worked by one agent at a time. Anyone in the console can see the queue, but reading the
   * case and acting on it needs the case to be held: taken when nobody has it, or taken over with an
   * explicit click when somebody does.
   */
  interface CaseAgent extends DeskAgent {
    /** Works at least one support queue: Customer Support, or a department cases can be sent to. */
    canHandleCases: boolean;
    isSuperAdmin: boolean;
  }

  async function caseAgent(req: any): Promise<CaseAgent> {
    const id = getUserId(req);
    if (req.staff) {
      const roles: string[] = req.staff.roles ?? [];
      const agent: DeskAgent = {
        id,
        name: req.staff.fullName?.trim() || "PulsePay Support",
        roles,
        department: req.staff.department ?? null,
      };
      return {
        ...agent,
        isSuperAdmin: isSuperAdminAgent(agent),
        canHandleCases: isSuperAdminAgent(agent) || rolesHandleCases(roles) || isDeskDepartment(agent.department),
      };
    }
    // Older harnesses with no staff session: the legacy customer-table flags.
    const [u] = id ? await db.select().from(users).where(eq(users.id, id)) : [];
    const flags = req.staffFlags;
    const superAdmin = !!(flags ? flags.isSuperAdmin : u?.isSuperAdmin);
    const support = !!(flags ? flags.isSupportAdmin : u && (u.isAdmin || u.isSupportAdmin));
    const roles = [...(superAdmin ? ["super_admin"] : []), ...(support ? ["support"] : [])];
    return {
      id,
      name: [u?.firstName, u?.lastName].filter(Boolean).join(" ").trim() || "PulsePay Support",
      roles,
      department: null,
      isSuperAdmin: superAdmin,
      canHandleCases: superAdmin || support,
    };
  }

  const agentActor = (agent: CaseAgent): Actor => ({ type: "agent", id: agent.id, name: agent.name });

  function otherDepartmentResponse(res: any, ticket: { reference: string; department?: string | null }) {
    res.status(403).json({
      code: "CASE_OTHER_DEPARTMENT",
      message: `Case ${ticket.reference} is with ${departmentLabel(ticket.department)}. Only that department can open it.`,
      department: ticket.department ?? DEFAULT_DESK_DEPARTMENT,
    });
  }

  function notHeldResponse(res: any, ticket: { assignedToAdminId: string | null; assignedToName?: string | null }) {
    res.status(403).json({
      code: "CASE_NOT_TAKEN",
      message: ticket.assignedToAdminId
        ? `${ticket.assignedToName || "Another agent"} is handling this case. Ask them to pass it to you.`
        : "Take this case before working on it.",
      heldBy: ticket.assignedToAdminId ? ticket.assignedToName || "Another agent" : null,
    });
  }

  /** The case named in the URL, only if the signed-in agent holds it and works its department. */
  async function loadHeldCase(req: any, res: any) {
    const reference = normaliseTicketReference(req.params.reference);
    const ticket = reference ? await TicketService.getByReference(reference) : null;
    if (!ticket) {
      res.status(404).json({ message: "Ticket not found" });
      return null;
    }
    const agent = await caseAgent(req);
    if (!servesDepartment(agent, ticket.department)) {
      otherDepartmentResponse(res, ticket);
      return null;
    }
    if (!agent.id || ticket.assignedToAdminId !== agent.id) {
      notHeldResponse(res, ticket);
      return null;
    }
    return { ticket, agent };
  }

  /** For routes addressed by a file id: the file's case must be held by this agent. */
  async function agentHoldsTicket(req: any, res: any, ticketId: number | null): Promise<boolean> {
    const ticket = ticketId ? await TicketService.getById(ticketId) : null;
    if (!ticket) {
      res.status(404).json({ message: "Attachment not found" });
      return false;
    }
    const agent = await caseAgent(req);
    if (!servesDepartment(agent, ticket.department)) {
      otherDepartmentResponse(res, ticket);
      return false;
    }
    if (!agent.id || ticket.assignedToAdminId !== agent.id) {
      notHeldResponse(res, ticket);
      return false;
    }
    return true;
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
  app.post("/api/support/contact", publicSupportLimiter, async (req, res) => {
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

      /*
       * Bound every field an anonymous caller controls.
       *
       * There were no length limits here. The only ceiling was the global 12 MB
       * JSON body limit, so one unauthenticated request could store megabytes, and
       * the values are rendered in the agent console and quoted into notification
       * email. Rejecting is better than silently truncating: a customer whose
       * message was cut in half would not know the agent is reading a fragment.
       */
      const tooLong = ([
        ["name", name, 120],
        ["email", email, 254],
        ["phone", phone, 32],
        ["subject", subject, 200],
        ["message", message, 5000],
        ["reference", reference, 120],
      ] as const).find(([, value, max]) => typeof value === "string" && value.trim().length > max);
      if (tooLong) {
        res.status(400).json({
          message: `Your ${tooLong[0]} is too long — please keep it under ${tooLong[2]} characters.`,
        });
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

  // ── PulseAssist support chat ─────────────────────────────────────────────
  /**
   * The original chat endpoint, now a thin front door onto a live-chat SESSION.
   *
   * ## Why it still exists
   *
   * Installed apps call it. An endpoint that customers' phones are pointed at cannot be replaced by
   * deleting it, so it now does exactly what the session endpoints do — same store, same thread, same
   * agent queue — and an app that has not been updated keeps working, just without live delivery.
   *
   * ## What changed inside it
   *
   * It no longer creates a CASE. A [HANDOVER] used to raise a `PP-` ticket and escalate it, which is
   * how asking to speak to somebody produced an email telling the customer to reply to that email to
   * continue a live conversation. Now it moves the session into the agent queue, in place, and a
   * person joins the thread the customer is already looking at. Cases are still created by the
   * raise-a-case flow, and only by it.
   *
   * `history` in the request body is now IGNORED. The server holds the conversation, so a
   * client-supplied copy is at best redundant and at worst a caller telling us what we said.
   */
  app.post("/api/support/chat", isAuthenticated, supportChatLimiter, async (req: any, res) => {
    try {
      const { message } = req.body ?? {};
      if (!message?.trim()) {
        res.status(400).json({ message: "Message required" });
        return;
      }

      // Cap message length to prevent inflated AI prompts (mirrors the 5000-char
      // limit on the public contact route).
      if (String(message).trim().length > 5000) {
        res.status(400).json({ message: "Message is too long — please keep it under 5,000 characters." });
        return;
      }

      const text = String(message).trim();
      const userId = getUserId(req);
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (!user) {
        res.status(404).json({ message: "Account not found" });
        return;
      }

      const session = await liveChat.openSessionFor(userId);
      await liveChat.appendMessage({ sessionId: session.id, author: "customer", text });
      const currentSession = await liveChat.sessionById(session.id);

      /* A person already owns this conversation (or it is queued/resolved), so AI stays out. */
      if (!currentSession || currentSession.status === "HUMAN_ACTIVE" || currentSession.status === "RESOLVED") {
        res.json({
          reply: null,
          handover: currentSession?.status === "ESCALATION_PENDING" || currentSession?.status === "HUMAN_ACTIVE",
          withAgent: currentSession?.status === "HUMAN_ACTIVE",
          sessionId: session.id,
          sessionStatus: customerStateContract(currentSession?.status ?? session.status).status,
          state: currentSession?.status ?? session.status,
          collection: customerTriage((currentSession ?? session).triageState),
        });
        return;
      }

      /*
       * History comes from the store, and the customer's new message is dropped from the tail because
       * it is passed separately as `message`.
       */
      const thread = await liveChat.messagesSince(session.id, 0);
      const history = thread
        .filter((m) => m.author === "customer" || m.author === "assistant")
        .slice(-13, -1)
        .map((m) => ({
          role: m.author === "customer" ? ("user" as const) : ("assistant" as const),
          text: m.text,
        }));

      const result = await processSupportTurn({ sessionId: session.id, user, message: text, history });
      if (result.escalationCreated) {
        void drainSupportNotificationIntents().catch((error) =>
          console.warn(`[Support chat] notification fast-path failed: ${error?.message}`),
        );
      }

      res.json({
        reply: result.reply,
        handover: result.escalationCreated,
        withAgent: result.session.status === "HUMAN_ACTIVE",
        sessionId: session.id,
        sessionStatus: customerStateContract(result.session.status).status,
        state: result.session.status,
        collection: customerTriage(result.triage),
        /*
         * `ticketReference` is deliberately absent now. There is no case for a chat, and returning a
         * reference would put one back on the customer's screen.
         */
        ...(result.degraded ? { degraded: true } : {}),
      });
    } catch (e: any) {
      console.error("[Support Chat] Error:", e?.message);
      res.status(500).json({
        reply: "Support chat is temporarily unavailable. Please report your issue directly.",
        handover: false,
      });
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
       * The ticket stays at RECEIVED, so the customer sees "Submitted" and it lands in the
       * admin Open queue for an agent to pick up.
       *
       * It is deliberately NOT auto-escalated any more. Escalating every new ticket on creation
       * had three reported consequences: the customer saw a brand-new report as "Escalated"
       * instead of "Submitted"; fresh submissions were buried under the alarming Escalated
       * bucket instead of appearing as new; and an agent moving the case to "Under review" looked
       * like it did nothing, because Escalated and Under review sit on the same step of the
       * customer's tracker. Escalation is now a deliberate move an agent makes when a case
       * genuinely needs a specialist.
       *
       * Every case still reaches a human — RECEIVED tickets are in the Open queue; AI assist is
       * disabled. Sensitive/fraud reports keep their raised priority (initialPriority), and
       * fraud/unauthorised claims still open a dedicated fraud investigation inside
       * TicketService.create — both independent of this ticket's status.
       */
      res.status(201).json(await toCustomerTicket(ticket));
    } catch (e: any) {
      console.error("[Support] ticket creation failed:", e?.message);
      res.status(500).json({ message: "Could not create your ticket. Please try again." });
    }
  });

  // ── Customer: list ──────────────────────────────────────────────────────
  app.get("/api/support/tickets", isAuthenticated, async (req: any, res) => {
    try {
      const tickets = await TicketService.listForCustomer(getUserId(req));
      /*
       * `Promise.all`, because `toCustomerTicket` is async.
       *
       * It became async when it started resolving a transfer's live public reference, and five call
       * sites gained an `await` in that change. This one is inside a `.map()` and did not, so the
       * route serialised an array of PROMISES. `JSON.stringify` of a promise is `{}`, so every field
       * of every ticket arrived undefined: the customer's "My feedback" list showed blank subjects,
       * "Updated Invalid Date", an empty status pill, and — because `isOpenTicket(undefined)` is
       * false — filed every case under Closed. The data was never wrong; none of it was ever sent.
       *
       * Called through an arrow rather than passed by reference: `.map` also supplies the index and
       * the array, and a serialiser that silently accepts extra arguments is how the next version of
       * this bug gets in.
       */
      res.json({ tickets: await Promise.all(tickets.map((t) => toCustomerTicket(t))) });
    } catch (e: any) {
      console.error("[Support] ticket list failed:", e?.message);
      res.status(500).json({ message: "Could not load your tickets" });
    }
  });

  // ── Customer: one ticket, with thread and timeline ──────────────────────
  app.get("/api/support/tickets/:reference", isAuthenticated, async (req: any, res) => {
    const ticket = await loadOwnTicket(req, res);
    if (!ticket) return;
    const [messages, events, uploads] = await Promise.all([
      TicketService.messages(ticket.id, { includeInternal: false }),
      TicketService.events(ticket.id),
      listOwnUploads(ticket.id, getUserId(req)),
    ]);
    res.json({
      ...(await toCustomerTicket(ticket)),
      attachments: uploads,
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
          // Staff write the detail for each other, so it never reaches the customer.
          detail: null,
          createdAt: e.createdAt,
        })),
    });
  });

  // ── Customer: attachments on their own report ──────────────────────────
  //
  // A screenshot of the error, the debit alert from another bank, a receipt. Ownership is the
  // ticket's: `loadOwnTicket` scopes by reference AND the signed-in customer, and every attachment
  // read is scoped by ticket AND user again, so neither a reference nor an attachment id can reach
  // another customer's file — an unknown id and someone else's id are the same 404.
  async function listOwnUploads(ticketId: number, userId: string) {
    const rows = await db
      .select({
        id: supportTicketUploads.id,
        filename: supportTicketUploads.filename,
        contentType: supportTicketUploads.contentType,
        sizeBytes: supportTicketUploads.sizeBytes,
        createdAt: supportTicketUploads.createdAt,
      })
      .from(supportTicketUploads)
      .where(and(eq(supportTicketUploads.ticketId, ticketId), eq(supportTicketUploads.userId, userId)))
      .catch(() => []);
    return rows;
  }

  const MAX_UPLOADS_PER_TICKET = 5;

  const acceptOneFile: RequestHandler = (req, res, next) => {
    kycUpload.single("file")(req, res, (err: any) => {
      if (!err) return next();
      const tooBig = err?.code === "LIMIT_FILE_SIZE";
      res.status(tooBig ? 413 : 400).json({
        code: tooBig ? "ATTACHMENT_TOO_LARGE" : "ATTACHMENT_REJECTED",
        message: tooBig ? "That file is larger than 5 MB." : "Attach a photo (JPG, PNG, WebP) or a PDF.",
      });
    });
  };

  app.post(
    "/api/support/tickets/:reference/attachments",
    isAuthenticated,
    supportChatLimiter,
    acceptOneFile,
    async (req: any, res) => {
      const ticket = await loadOwnTicket(req, res);
      if (!ticket) return;
      if (!customerCanUpload(ticket)) {
        res.status(409).json({
          code: "ATTACHMENTS_CLOSED",
          message: "This case isn't taking files right now. If we need any, we'll email you and open uploads here.",
        });
        return;
      }
      const userId = getUserId(req);
      const file = req.file as { buffer: Buffer; originalname: string; size: number } | undefined;
      if (!file?.buffer?.length) {
        res.status(400).json({ code: "ATTACHMENT_REQUIRED", message: "Choose a file to attach." });
        return;
      }

      // The bytes decide what the file is, not its name.
      const problem = validateDocumentBytes(file.buffer, file.originalname);
      const format = sniffDocumentFormat(file.buffer);
      if (problem || !format) {
        res.status(400).json({ code: problem?.code ?? "ATTACHMENT_REJECTED", message: problem?.message ?? "Attach a photo or a PDF." });
        return;
      }

      const existing = await listOwnUploads(ticket.id, userId);
      if (existing.length >= MAX_UPLOADS_PER_TICKET) {
        res.status(409).json({
          code: "ATTACHMENT_LIMIT",
          message: `A report can have up to ${MAX_UPLOADS_PER_TICKET} files.`,
        });
        return;
      }

      try {
        const safeName =
          String(file.originalname ?? "attachment").replace(/[^A-Za-z0-9._ -]/g, "_").slice(0, 100) || "attachment";
        const contentType = contentTypeForFormat(format);
        const storageKey = await StorageService.putSupportAttachment(userId, file.buffer, safeName, contentType);
        const [row] = await db
          .insert(supportTicketUploads)
          .values({ ticketId: ticket.id, userId, storageKey, filename: safeName, contentType, sizeBytes: file.buffer.length })
          .returning({
            id: supportTicketUploads.id,
            filename: supportTicketUploads.filename,
            contentType: supportTicketUploads.contentType,
            sizeBytes: supportTicketUploads.sizeBytes,
            createdAt: supportTicketUploads.createdAt,
          });
        // A file sent after the report was made is an answer to a request, so the agent is told.
        const answersRequest = !!ticket.customerUploadsOpen;
        if (answersRequest) {
          const [user] = await db.select().from(users).where(eq(users.id, userId));
          const actor = actorFromUser(user);
          await TicketService.recordCustomerUpload(ticket.id, actor, safeName);
        }
        res.status(201).json({ attachment: row });
      } catch (e: any) {
        console.error("[Support] attachment upload failed:", e?.code ?? "", e?.message);
        res.status(503).json({ code: "ATTACHMENT_STORAGE_UNAVAILABLE", message: "We couldn't save that file. Please try again." });
      }
    },
  );

  async function sendUpload(res: any, row: { storageKey: string; filename: string; contentType: string }) {
    let doc;
    try {
      doc = await StorageService.getDocument(row.storageKey);
    } catch {
      res.status(503).json({ message: "File storage is unavailable. Try again shortly." });
      return;
    }
    if (!doc) {
      res.status(404).json({ message: "Attachment not found" });
      return;
    }
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Type", row.contentType);
    res.setHeader("Content-Length", String(doc.body.length));
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Disposition", `attachment; filename="${row.filename.replace(/["\\\r\n]/g, "_")}"`);
    res.send(doc.body);
  }

  app.get("/api/support/tickets/:reference/attachments/:id", isAuthenticated, async (req: any, res) => {
    const ticket = await loadOwnTicket(req, res);
    if (!ticket) return;
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(404).json({ message: "Attachment not found" });
      return;
    }
    const [row] = await db
      .select()
      .from(supportTicketUploads)
      .where(and(
        eq(supportTicketUploads.id, id),
        eq(supportTicketUploads.ticketId, ticket.id),
        eq(supportTicketUploads.userId, getUserId(req)),
      ))
      .limit(1);
    if (!row) {
      res.status(404).json({ message: "Attachment not found" });
      return;
    }
    await sendUpload(res, row);
  });

  // ── Customer: reply ─────────────────────────────────────────────────────
  // The case screen is for tracking only. When support needs something they email the customer,
  // and the customer's reply to that email lands on the case through inboundEmail.ts. Older app
  // builds still have a reply box, so they get a clear answer instead of a silent failure.
  app.post("/api/support/tickets/:reference/messages", isAuthenticated, async (_req: any, res) => {
    res.status(410).json({
      code: "CASE_REPLIES_BY_EMAIL",
      message: "Replies to a case are by email. Reply to the last email we sent you about this case.",
    });
  });

  // ── Customer: ask PulseAssist about this case ──────────────────────────
  // AI assistance has been disabled. All tickets go directly to human agents.
  app.post("/api/support/tickets/:reference/assist", isAuthenticated, checkSuspension, async (req: any, res) => {
    res.status(410).json({
      message: "AI assistance is not available. Your ticket has been sent to our support team.",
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
    res.json(await toCustomerTicket(updated));
  });

  // ── Customer: confirm resolution / reopen ──────────────────────────────
  app.post("/api/support/tickets/:reference/confirm", isAuthenticated, async (req: any, res) => {
    const ticket = await loadOwnTicket(req, res);
    if (!ticket) return;

    /*
     * ── "WAS YOUR ISSUE RESOLVED?" IS ANSWERED HERE ──────────────────────────
     *
     * Recorded on the confirm route rather than on a route of its own, because the answer and the
     * confirmation are the same customer action. The screen asks one question — Yes / No — and "Yes"
     * IS the confirmation this endpoint already models. A separate `/satisfaction` endpoint would have
     * meant two writes for one tap, able to disagree about whether the customer answered.
     *
     * `resolved` is optional so an older client that just posts `{}` still confirms exactly as before.
     * When absent the satisfaction columns are left NULL — "not asked" — which is the honest record
     * rather than a `true` inferred from the fact they pressed a button.
     *
     * A "No" does NOT confirm. It is written as the satisfaction answer and the case is left in
     * RESOLVED for the customer to reopen with a reason, because "no, it isn't fixed" is the reopen
     * signal and silently closing a case on it would be the exact opposite of what they said.
     */
    const hasAnswer = typeof req.body?.resolved === "boolean";
    const answeredResolved: boolean | null = hasAnswer ? Boolean(req.body.resolved) : null;
    // Capped where the input arrives. A comment is only meaningful on a "No".
    const comment =
      answeredResolved === false && typeof req.body?.comment === "string"
        ? req.body.comment.trim().slice(0, 500) || null
        : null;

    if (answeredResolved === false) {
      const updated = await TicketService.recordSatisfaction(ticket.id, {
        resolved: false,
        comment,
      });
      if (!updated) {
        res.status(409).json({ message: "Only a resolved case can be rated." });
        return;
      }
      res.json(await toCustomerTicket(updated));
      return;
    }

    const updated = await TicketService.confirmResolution(ticket.id, {
      type: "customer",
      id: ticket.userId,
      name: "Customer",
    });
    if (!updated) {
      res.status(409).json({ message: "Only a resolved case can be confirmed." });
      return;
    }
    /*
     * Written after the confirmation, and only when the customer actually answered. Not folded into
     * `confirmResolution` because that function is also called by paths with no customer answer to
     * record, and giving it an optional satisfaction argument would let a caller imply one.
     */
    const withAnswer = hasAnswer
      ? await TicketService.recordSatisfaction(ticket.id, { resolved: true, comment: null })
      : null;
    res.json(await toCustomerTicket(withAnswer ?? updated));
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
    res.json(await toCustomerTicket(result.ticket));
  });

  // ══ ADMIN ═══════════════════════════════════════════════════════════════

  /** One queue for every case, whatever it was raised through. */
  app.get("/api/admin/support/tickets", isAdminMiddleware, async (req: any, res) => {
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
        statuses = [...OPEN_STATUSES];
      } else if (filter === "under_review") {
        statuses = ["UNDER_REVIEW"];
      } else if (filter === "waiting_customer") {
        // "Awaiting Customer" bucket.
        statuses = ["ACTION_REQUIRED"];
      } else if (filter === "awaiting_provider") {
        statuses = ["AWAITING_PROVIDER"];
      } else if (filter === "escalated") {
        statuses = ["ESCALATED"];
      } else if (filter === "resolved") {
        // A resolved case that has since been closed still belongs in "Resolved".
        statuses = ["RESOLVED", "CLOSED"];
      } else if (filter === "rejected") {
        statuses = ["REJECTED"];
      } else if (filter === "unassigned" || filter === "mine") {
        // Work views: open cases nobody holds, or open cases the agent holds.
        statuses = [...OPEN_STATUSES];
      }
      // filter "all" applies no status filter.

      // Each agent sees the queues of the departments they work; super admins see every queue.
      const agent = await caseAgent(req);
      const scope = deskScope(agent);
      const wanted = String(req.query.department ?? "").trim().toUpperCase();
      const tickets = await TicketService.adminList({
        status: statuses,
        assignedTo: filter === "mine" ? agent.id : undefined,
        unassigned: filter === "unassigned",
        search: String(req.query.search ?? ""),
        limit: Math.min(Number(req.query.limit) || 100, 200),
        scope,
        department: isDeskDepartment(wanted) ? wanted : undefined,
      });
      res.json({
        tickets,
        counts: await TicketService.adminCounts(agent.id, scope),
        agent: { department: agent.department, isSuperAdmin: agent.isSuperAdmin },
      });
    } catch (e: any) {
      console.error("[Support] admin list failed:", e?.message);
      res.status(500).json({ message: "Could not load the support queue" });
    }
  });

  app.get("/api/admin/support/tickets/:reference", isAdminMiddleware, async (req: any, res) => {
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
    /*
     * Only the agent holding the case reads it. Everyone else gets the outline the queue already
     * shows, and the console offers Take or Take over. No customer details, thread or files.
     */
    const agent = await caseAgent(req);
    if (!servesDepartment(agent, ticket.department)) {
      otherDepartmentResponse(res, ticket);
      return;
    }
    if (!agent.id || ticket.assignedToAdminId !== agent.id) {
      res.json({
        locked: true,
        canHandleCases: agent.canHandleCases,
        // Only a super admin can move a case away from the agent working it.
        canTakeOver: agent.isSuperAdmin && !!ticket.assignedToAdminId,
        ticket: {
          id: ticket.id,
          reference: ticket.reference,
          subject: ticket.subject,
          category: ticket.category,
          issueType: ticket.issueType,
          status: ticket.status,
          priority: ticket.priority,
          source: ticket.source,
          createdAt: ticket.createdAt,
          updatedAt: ticket.updatedAt,
          assignedToAdminId: ticket.assignedToAdminId,
          assignedToName: ticket.assignedToAdminId ? ticket.assignedToName || "Another agent" : null,
          assignedAt: ticket.assignedAt,
          department: ticket.department ?? DEFAULT_DESK_DEPARTMENT,
          departmentLabel: departmentLabel(ticket.department),
        },
      });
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

    /*
     * The LIVE linked transaction — for the provider-investigation and refund/reversal view.
     *
     * The ticket carries a SNAPSHOT taken when the case was opened; that is what the case is
     * about, but it goes stale. An operator working a payment dispute needs the CURRENT state:
     * did the partner requery land, has it settled, what did the provider say. So this reads the
     * authoritative `transactions` row afresh. Strictly read-only — no money moves here; the
     * money actions live behind the finance-gated Transaction Trace, which this links to.
     */
    let linkedTransaction: Record<string, unknown> | null = null;
    if (ticket.transactionId) {
      const [tx] = await db
        .select()
        .from(transactions)
        .where(eq(transactions.id, ticket.transactionId))
        .limit(1);
      if (tx) {
        const internalTransferMatch =
          tx.type === "bank_transfer"
            ? /^PP-XFER-(\d+)$/.exec(String((tx as any).gatewayTransactionReference ?? ""))
            : null;
        const [bankTransfer] = internalTransferMatch?.[1]
          ? await db
              .select({
                id: bankTransfers.id,
                publicReference: bankTransfers.publicReference,
                gatewayReference: bankTransfers.gatewayReference,
              })
              .from(bankTransfers)
              .where(eq(bankTransfers.id, Number(internalTransferMatch[1])))
              .limit(1)
          : [];
        linkedTransaction = {
          id: tx.id,
          reference:
            bankTransfer?.publicReference ?? (tx as any).walletTransactionReference ?? null,
          // Admin-only investigation field: exactly the correlation submitted to
          // 9PSB. A historical null gateway uses the legacy PP-XFER wire fallback;
          // the customer's public reference is never mistaken for provider evidence.
          providerReference:
            tx.type === "bank_transfer" && bankTransfer
              ? transferProviderReference(bankTransfer)
              : (tx as any).gatewayTransactionReference ?? null,
          type: tx.type,
          direction: (tx as any).direction ?? null,
          amount: tx.amount,
          status: tx.status,
          // Provider investigation state — what our payment partner reports and where
          // reconciliation stands.
          providerStatus: (tx as any).providerStatus ?? null,
          reconciliationStatus: (tx as any).reconciliationStatus ?? null,
          lastRequeryAt: (tx as any).lastRequeryAt ?? null,
          requeryAttempts: (tx as any).requeryAttempts ?? null,
          createdAt: tx.createdAt,
          /*
           * ── WHICH PROVIDER HOLDS THIS, FOR THE AGENT WORKING THE CASE ─────
           *
           * The same computation the transaction trace uses, from the same module, because an agent
           * about to tell a customer "we're checking with the provider" needs to know WHICH — and
           * the reported confusion was reading a card issuer's reference inside a 9PSB-branded
           * screen and concluding 9PSB.
           *
           * Called rather than reimplemented: two places deciding which rail a movement is on drift
           * apart the first time either is touched, and support and finance disagreeing about that
           * on the same transaction is how a customer gets two different answers.
           *
           * Guarded, because attribution is a nicety on this screen and the case notes are not. A
           * failed supporting read must not take out the ticket a customer is waiting on.
           */
          providerAttribution: await attributeLedgerRow(tx, {
            knownOwnerId: ticket.userId,
          }).catch(() => null),
        };
      }
    }

    res.json({
      locked: false,
      canHandleCases: agent.canHandleCases,
      ticket: {
        ...ticket,
        department: ticket.department ?? DEFAULT_DESK_DEPARTMENT,
        departmentLabel: departmentLabel(ticket.department),
        // What the customer actually sees — ticket-aware so a closed-declined case
        // and an open fraud report read correctly in the "Customer sees:" line.
        customerFacingStatus: customerFacingForTicket(ticket),
        allowedTransitions: allowedTransitions(ticket.status as TicketStatus),
      },
      /*
       * The phone is masked here too.
       *
       * A support agent opening a ticket does not need the full number to answer it, and
       * this sidebar is the single most-viewed customer record in the console. The
       * agent-facing reveal lives on the customer's own record
       * (`POST /api/admin/users/:userId/reveal-contact`), where it is password-checked and
       * recorded — so the number is one deliberate click away rather than on every ticket.
       *
       * A ticket raised by someone who is NOT a customer carries the contact details they
       * typed into the public form themselves, and those are masked on the same rule: the
       * console does not need to display a full number to work.
       */
      customer: customer
        ? {
            id: customer.id,
            name: [customer.firstName, customer.lastName].filter(Boolean).join(" ").trim(),
            email: customer.email,
            /*
             * In full. A ticket is the one place an agent has to be able to read the number back to
             * the customer — most often to confirm which line an airtime or data top-up went to —
             * and a masked number cannot settle that, because the prefix identifies nobody and the
             * last three digits do not separate the intended line from a typo one digit out.
             */
            phone: customer.phone,
            kycTier: customer.kycTier,
          }
        : {
            name: ticket.contactName,
            email: ticket.contactEmail,
            // The contact number the reporter gave. Masking the only way to call them back is
            // self-defeating on a support ticket.
            phone: ticket.contactPhone,
          },
      messages,
      timeline: events,
      attachments: await db
        .select()
        .from(supportTicketAttachments)
        .where(eq(supportTicketAttachments.ticketId, ticket.id)),
      // Files the customer attached in the app. Served by /api/admin/support/customer-attachments/:id.
      customerAttachments: await db
        .select({
          id: supportTicketUploads.id,
          filename: supportTicketUploads.filename,
          contentType: supportTicketUploads.contentType,
          sizeBytes: supportTicketUploads.sizeBytes,
          createdAt: supportTicketUploads.createdAt,
        })
        .from(supportTicketUploads)
        .where(eq(supportTicketUploads.ticketId, ticket.id))
        .catch(() => []),
      // The live linked transaction (provider investigation + refund/reversal state). Null
      // when the case is not attached to a transaction.
      linkedTransaction,
      /*
       * DIAGNOSTIC ONLY.
       *
       * Deliberately a sibling of the case rather than a field on it, and named
       * `diagnostics` so it reads as such. The agent workflow must not depend on
       * knowing the courier: a case that arrived by email is handled exactly like one
       * opened in the app, and no screen should make the provider a decision the
       * agent has to think about. This exists so that "the customer says they never
       * got our reply" is answerable without shell access.
       */
      diagnostics: {
        emailProvider: activeEmailProviderName(),
        inboundEmailEnabled: inboundEmailEnabled(),
        /** Which courier carried each email on this case, if any did. */
        messageChannels: messages.reduce<Record<string, number>>((acc, m: any) => {
          const key = m.channel === "email" ? `email:${m.emailProvider ?? "unknown"}` : "app";
          acc[key] = (acc[key] ?? 0) + 1;
          return acc;
        }, {}),
      },
    });
  });

  /** A file a customer attached in the app. Staff only; always downloaded, never rendered inline. */
  app.get("/api/admin/support/customer-attachments/:id", isAdminMiddleware, async (req: any, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      res.status(400).json({ message: "Invalid attachment id" });
      return;
    }
    const [row] = await db.select().from(supportTicketUploads).where(eq(supportTicketUploads.id, id)).limit(1);
    if (!row) {
      res.status(404).json({ message: "Attachment not found" });
      return;
    }
    if (!(await agentHoldsTicket(req, res, row.ticketId))) return;
    await sendUpload(res, row);
  });

  /**
   * Fetch one inbound attachment, on demand, through the provider adapter.
   *
   * The bytes are not stored by PulsePay — see migrate_support_email.ts for why —
   * so this proxies a fresh, short-lived provider URL. Admin-only: an inbound
   * attachment is unverified content from an anonymous sender, and is not something
   * to expose on a public URL.
   */
  app.get(
    "/api/admin/support/attachments/:id",
    isAdminMiddleware,
    async (req: any, res) => {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) {
        res.status(400).json({ message: "Invalid attachment id" });
        return;
      }
      const [row] = await db
        .select()
        .from(supportTicketAttachments)
        .where(eq(supportTicketAttachments.id, id))
        .limit(1);
      if (!row) {
        res.status(404).json({ message: "Attachment not found" });
        return;
      }
      if (!(await agentHoldsTicket(req, res, row.ticketId))) return;
      if (!row.providerEmailId || !row.providerAttachmentId) {
        res.status(409).json({ message: "This attachment has no provider reference to fetch." });
        return;
      }

      /*
       * Fetched through the CURRENTLY ACTIVE provider, and only when it is the one
       * that carried the file. After a provider switch, old attachments are no longer
       * retrievable — the previous provider holds the bytes and we deliberately never
       * copied them. Saying so plainly beats a generic failure, and beats pretending
       * a different vendor can serve another vendor's storage.
       */
      const provider = activeEmailProvider();
      if (!provider || (row.emailProvider && row.emailProvider !== provider.name)) {
        res.status(409).json({
          message: `This file was received via "${row.emailProvider ?? "unknown"}", which is no longer the active email provider. It cannot be retrieved.`,
        });
        return;
      }

      const file = await provider.fetchInboundAttachment({
        providerEmailId: row.providerEmailId,
        providerAttachmentId: row.providerAttachmentId,
      });
      if (!file) {
        res.status(502).json({ message: "The email provider could not supply this file." });
        return;
      }

      res.setHeader("Content-Type", file.contentType ?? row.contentType ?? "application/octet-stream");
      // Always an attachment, never inline: this is unverified content from an
      // anonymous sender and must not be rendered in the admin origin.
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${row.filename.replace(/["\\\r\n]/g, "_")}"`,
      );
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.send(file.content);
    },
  );

  /** Agent reply, or an internal note that the customer never sees. */
  app.post("/api/admin/support/tickets/:reference/messages", isAdminMiddleware, async (req: any, res) => {
    const held = await loadHeldCase(req, res);
    if (!held) return;
    const { ticket, agent } = held;
    const body = String(req.body?.body ?? "").trim();
    if (!body) {
      res.status(400).json({ message: "Write a message first" });
      return;
    }
    const isInternalNote = req.body?.internal === true;

    /*
     * A reply that asks the customer for something should stop the case sitting in the review queue
     * as though we were still working it. The agent opts in, because only they know whether they
     * asked a question. It sends one email with their words and the case number.
     */
    if (!isInternalNote && req.body?.requestInformation === true) {
      const updated = await TicketService.requestInformation(
        ticket.id,
        agentActor(agent),
        body,
        req.body?.allowUploads === true,
      );
      if (!updated) {
        res.status(409).json({ message: "A finished case can't ask the customer for more." });
        return;
      }
      await auditLog(req, "SUPPORT_REQUEST_INFORMATION", "support_ticket", ticket.reference, {
        reference: ticket.reference,
        allowUploads: req.body?.allowUploads === true,
      });
      res.json({ ok: true, ticket: updated });
      return;
    }

    await TicketService.addMessage({
      ticketId: ticket.id,
      authorType: "agent",
      authorId: agent.id,
      // Customers see the team, not an individual's name — support staff should
      // not be personally identifiable to the public.
      authorName: isInternalNote ? agent.name : "PulsePay Support",
      body,
      isInternalNote,
    });

    await auditLog(req, isInternalNote ? "SUPPORT_INTERNAL_NOTE" : "SUPPORT_REPLY", "support_ticket", ticket.reference, {
      reference: ticket.reference,
    });
    res.json({ ok: true, ticket: await TicketService.getById(ticket.id) });
  });

  /** Let the customer add files to their case, or stop them. */
  app.post("/api/admin/support/tickets/:reference/customer-uploads", isAdminMiddleware, async (req: any, res) => {
    const held = await loadHeldCase(req, res);
    if (!held) return;
    const { ticket, agent } = held;
    const open = req.body?.open === true;
    if (open && ticket.status === "CLOSED") {
      res.status(409).json({ message: "This case is closed." });
      return;
    }
    const updated = await TicketService.setCustomerUploads(ticket.id, open, agentActor(agent));
    await auditLog(req, open ? "SUPPORT_UPLOADS_OPENED" : "SUPPORT_UPLOADS_CLOSED", "support_ticket", ticket.reference, {});
    res.json({ ok: true, ticket: updated });
  });

  /**
   * The resolution outcomes an agent may choose. Served from the server so the
   * picker cannot offer a code the route will reject.
   */
  app.get("/api/admin/support/resolution-outcomes", isAdminMiddleware, async (_req, res) => {
    res.json({ outcomes: listResolutionOutcomes(), priorities: TICKET_PRIORITIES });
  });

  /**
   * Cases that have missed, or are about to miss, their service target.
   *
   * This is the report that did not exist. "How many complaints are overdue right
   * now" is the first question a complaint-handling function is judged on, and
   * before this there was no way to answer it — no target, no deadline, no flag.
   *
   * Sorted by how late each case is, so the worst one is first rather than the
   * newest.
   */
  app.get("/api/admin/support/sla", isAdminMiddleware, async (_req: any, res) => {
    try {
      const open = await db
        .select()
        .from(supportTickets)
        .where(notInArray(supportTickets.status, ["RESOLVED", "REJECTED", "CLOSED"]));

      const now = new Date();
      const assessed = open.map((t: any) => ({ ticket: t, sla: evaluateSla(t, now) }));

      const shape = (x: { ticket: any; sla: any }) => ({
        reference: x.ticket.reference,
        subject: x.ticket.subject,
        category: x.ticket.category,
        status: x.ticket.status,
        priority: x.ticket.priority,
        assignedToAdminId: x.ticket.assignedToAdminId,
        createdAt: x.ticket.createdAt,
        firstResponseDueAt: x.ticket.firstResponseDueAt,
        resolutionDueAt: x.ticket.resolutionDueAt,
        firstRespondedAt: x.ticket.firstRespondedAt,
        slaState: x.sla.state,
        minutesToFirstResponse: x.sla.minutesToFirstResponse,
        firstResponseBreached: x.sla.firstResponseBreached,
        resolutionBreached: x.sla.resolutionBreached,
        // Minutes late, for sorting. Negative means still in time.
        minutesLate: x.sla.nextDueAt
          ? Math.round((now.getTime() - new Date(x.sla.nextDueAt).getTime()) / 60000)
          : 0,
      });

      const byLatest = (a: any, b: any) => b.minutesLate - a.minutesLate;
      const breached = assessed.filter((x) => x.sla.state === "BREACHED").map(shape).sort(byLatest);
      const dueSoon = assessed.filter((x) => x.sla.state === "DUE_SOON").map(shape).sort(byLatest);

      /*
       * Historic breaches too. A case that was late and then resolved evaluates as
       * MET, so without the stored `slaBreachedAt` stamp the report would show a
       * clean sheet the moment the backlog was cleared.
       */
      const [historic] = (await executeRows(sql`
        SELECT
          COUNT(*) FILTER (WHERE sla_breached_at IS NOT NULL)::int AS ever_breached,
          COUNT(*) FILTER (WHERE sla_breached_at IS NOT NULL
                             AND created_at >= now() - interval '30 days')::int AS breached_30d,
          COUNT(*) FILTER (WHERE created_at >= now() - interval '30 days')::int AS opened_30d,
          COUNT(*) FILTER (WHERE first_responded_at IS NOT NULL
                             AND first_responded_at <= first_response_due_at)::int AS met_first_response
        FROM support_tickets
      `));

      const opened30 = historic?.opened_30d ?? 0;
      res.json({
        openCases: open.length,
        breached,
        dueSoon,
        counts: {
          breached: breached.length,
          dueSoon: dueSoon.length,
          onTime: assessed.filter((x) => x.sla.state === "ON_TIME").length,
          awaitingFirstResponse: assessed.filter((x) => !x.sla.responded).length,
        },
        historic: {
          everBreached: historic?.ever_breached ?? 0,
          breachedLast30Days: historic?.breached_30d ?? 0,
          openedLast30Days: opened30,
          metFirstResponse: historic?.met_first_response ?? 0,
          breachRate30Days: opened30 > 0
            ? Number(((historic?.breached_30d ?? 0) / opened30).toFixed(3))
            : 0,
        },
        targets: Object.fromEntries(TICKET_PRIORITIES.map((p) => [p, slaFor(p)])),
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  /**
   * Change a case's priority.
   *
   * Priority was set once at creation by a keyword rule and then never changeable
   * by anyone — so an agent who realised a "normal" query was actually an
   * account takeover had no way to reflect that. Changing it re-derives the
   * deadlines from the ORIGINAL creation time, not from now: the customer has been
   * waiting since they filed, and restarting the clock on reprioritisation would
   * hide the wait.
   */
  app.patch("/api/admin/support/tickets/:reference/priority", isAdminMiddleware, async (req: any, res) => {
    try {
      const held = await loadHeldCase(req, res);
      if (!held) return;
      const { ticket, agent } = held;

      const priority = String(req.body?.priority ?? "").toLowerCase();
      if (!isTicketPriority(priority)) {
        res.status(400).json({ message: `Priority must be one of: ${TICKET_PRIORITIES.join(", ")}` });
        return;
      }
      const reason = String(req.body?.reason ?? "").trim();
      if (!reason) {
        res.status(400).json({ message: "Give a reason — it is recorded on the case timeline." });
        return;
      }

      const updated = await TicketService.setPriority(ticket.id, priority, agentActor(agent), reason);

      await auditLog(req, "SUPPORT_PRIORITY", "support_ticket", ticket.reference, { priority, reason });
      res.json({ ok: true, ticket: updated });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  /**
   * Open a case on a customer's behalf (for example after a phone call). The customer gets an
   * in-app notice and an email with the reference; the case enters the Open queue like any other.
   */
  app.post("/api/admin/support/tickets", isAdminMiddleware, async (req: any, res) => {
    try {
      const { userId, category, issueType, subject, description, priority } = req.body ?? {};
      const customerId = String(userId ?? "").trim();
      const [customer] = customerId ? await db.select().from(users).where(eq(users.id, customerId)) : [];
      if (!customer) {
        res.status(400).json({ code: "CUSTOMER_REQUIRED", message: "Choose the customer this case is for." });
        return;
      }
      if (!findCategory(String(category ?? ""))) {
        res.status(400).json({ message: "Choose a category" });
        return;
      }
      if (!findIssue(String(category), String(issueType ?? ""))) {
        res.status(400).json({ message: "Choose what went wrong" });
        return;
      }
      const cleanSubject = String(subject ?? "").trim().slice(0, 160);
      const cleanDescription = String(description ?? "").trim().slice(0, 5000);
      if (cleanSubject.length < 3) {
        res.status(400).json({ message: "Add a short subject the customer will recognise." });
        return;
      }
      if (cleanDescription.length < 10) {
        res.status(400).json({ message: "Describe the issue in a little more detail. The customer will see this." });
        return;
      }

      const agent = await caseAgent(req);
      const adminId = agent.id;
      const adminName = agent.name;

      const ticket = await TicketService.create(
        {
          userId: customer.id,
          source: "admin",
          category: String(category),
          issueType: String(issueType),
          subject: cleanSubject,
          description: cleanDescription,
        },
        { type: "agent", id: adminId, name: adminName },
      );
      if (!ticket) throw new Error("ticket was not created");

      const actor = { type: "agent" as const, id: adminId, name: adminName };
      const wanted = String(priority ?? "").toLowerCase();
      if (isTicketPriority(wanted) && wanted !== ticket.priority) {
        await TicketService.setPriority(ticket.id, wanted, actor, "Set when the case was opened");
      }
      // A case opened by someone outside Customer Support starts in their own department, so they
      // can open the case they just created.
      if (!servesDepartment(agent, null) && isDeskDepartment(agent.department)) {
        await db
          .update(supportTickets)
          .set({ department: agent.department })
          .where(eq(supportTickets.id, ticket.id))
          .catch((err: any) => console.warn(`[Support] could not set department on ${ticket.reference}:`, err?.message));
      }
      // The person who opened it holds it until they pass it on. The case already exists and the
      // customer has been told, so this must never fail the request.
      if (adminId) {
        await TicketService.assign(ticket.id, adminId, actor, adminName).catch((err: any) =>
          console.warn(`[Support] could not assign ${ticket.reference} to its creator:`, err?.message),
        );
      }

      await auditLog(req, "SUPPORT_CREATE_FOR_CUSTOMER", "support_ticket", ticket.reference, {
        userId: customer.id,
        category,
        issueType,
      });
      res.status(201).json({ ok: true, reference: ticket.reference });
    } catch (e: any) {
      console.error("[Support] admin ticket creation failed:", e?.message);
      res.status(500).json({ message: "Could not open the case. Please try again." });
    }
  });

  app.patch("/api/admin/support/tickets/:reference/status", isAdminMiddleware, async (req: any, res) => {
    const held = await loadHeldCase(req, res);
    if (!held) return;
    const { ticket, agent } = held;
    const to = String(req.body?.status ?? "").toUpperCase();
    if (!isTicketStatus(to)) {
      res.status(400).json({ message: `Unknown status. Valid: ${TICKET_STATUSES.join(", ")}` });
      return;
    }
    const resolution = String(req.body?.resolution ?? "").trim();
    if ((to === "RESOLVED" || to === "REJECTED") && !resolution) {
      // A disposition with no explanation is the commonest complaint about bank
      // support: the case concludes and the customer never learns what happened.
      // A decline especially must say why, in words the customer reads.
      res.status(400).json({ message: "Explain the outcome — the customer will see this." });
      return;
    }

    /*
     * A structured outcome is required alongside the free text on resolution.
     *
     * Free text alone tells one customer what happened and nothing else: you cannot
     * count how many disputes ended in a refund, separate a provider fault from a
     * customer error, or notice that one root cause produced forty cases. Both are
     * recorded — the prose for the customer, the code for everyone else.
     */
    const resolutionCode = req.body?.resolutionCode ? String(req.body.resolutionCode).trim() : "";
    let outcome = null;
    if (to === "RESOLVED" || to === "REJECTED") {
      outcome = findResolutionOutcome(resolutionCode);
      if (!outcome) {
        res.status(400).json({
          code: "RESOLUTION_CODE_REQUIRED",
          message: "Choose how this case was concluded.",
          outcomes: listResolutionOutcomes(),
        });
        return;
      }
      /*
       * A decline and a resolution are not interchangeable dispositions. REJECTED
       * means we could not approve what was asked, so its outcome must be one that
       * neither upholds the complaint nor returns money — an outcome like "Refunded"
       * or "Provider fault — resolved" is a RESOLVED. Keeping the two aligned is what
       * lets the customer-facing "Declined" derive purely from stored state.
       */
      if (to === "REJECTED" && (outcome.upheld || outcome.refundIssued)) {
        res.status(400).json({
          code: "OUTCOME_NOT_A_DECLINE",
          message:
            'That outcome upholds the complaint — use Resolve for it. A decline needs an outcome such as "No fault found".',
          outcomes: listResolutionOutcomes().filter((o) => !o.upheld && !o.refundIssued),
        });
        return;
      }
    }

    /*
     * A refunding outcome must state the amount.
     *
     * "Refunded" with no figure cannot be reconciled against the credits actually
     * issued, which is the one check that catches a refund that was promised and
     * never paid.
     */
    let refundAmount: number | null = null;
    if (outcome?.refundIssued) {
      const parsed = Number(req.body?.refundAmount);
      if (!Number.isFinite(parsed) || parsed <= 0) {
        res.status(400).json({
          code: "REFUND_AMOUNT_REQUIRED",
          message: `"${outcome.label}" needs the amount refunded, so it can be reconciled against the credit.`,
        });
        return;
      }
      refundAmount = parsed;
    }

    const adminId = agent.id;

    const updated = await TicketService.transition(
      ticket.id,
      to,
      agentActor(agent),
      {
        resolution: resolution || undefined,
        resolutionCode: outcome?.code,
        refundIssued: outcome?.refundIssued,
        refundAmount,
      },
    );
    if (!updated) {
      res.status(409).json({
        code: "ILLEGAL_TRANSITION",
        message: `Cannot move a ${ticket.status} case to ${to}.`,
        allowed: allowedTransitions(ticket.status as TicketStatus),
      });
      return;
    }

    if (to === "RESOLVED" || to === "REJECTED") {
      // The customer-facing explanation is posted to the thread so it sits in the
      // conversation the customer reads, not only in the status metadata. The resolved or
      // declined notice already carries it, so this adds no second notice.
      await TicketService.addMessage({
        ticketId: ticket.id,
        authorType: "agent",
        authorId: adminId,
        authorName: "PulsePay Support",
        body: resolution,
        notify: false,
      });
    }

    await auditLog(req, `SUPPORT_STATUS_${to}`, "support_ticket", ticket.reference, {
      from: ticket.status,
      to,
    });
    res.json({ ok: true, ticket: updated });
  });

  /*
   * Take a case nobody holds. While an agent is working a case nobody else can take it; they pass it
   * on themselves. A super admin can reassign a held case (someone off sick, a case stuck with
   * someone who has left), which needs `takeOver: true` and is written to the timeline and audit log.
   */
  app.post("/api/admin/support/tickets/:reference/assign", isAdminMiddleware, async (req: any, res) => {
    const reference = normaliseTicketReference(req.params.reference);
    const ticket = reference ? await TicketService.getByReference(reference) : null;
    if (!ticket) {
      res.status(404).json({ message: "Ticket not found" });
      return;
    }
    const agent = await caseAgent(req);
    if (!agent.id || !agent.canHandleCases) {
      res.status(403).json({
        code: "NOT_SUPPORT_STAFF",
        message: "Your account isn't set up to work support cases. Ask a super admin to add the Support role or a department.",
      });
      return;
    }
    if (!servesDepartment(agent, ticket.department)) {
      otherDepartmentResponse(res, ticket);
      return;
    }
    if (ticket.assignedToAdminId === agent.id) {
      res.json({ ok: true, ticket });
      return;
    }
    const heldBySomeoneElse = !!ticket.assignedToAdminId;
    if (heldBySomeoneElse && !(agent.isSuperAdmin && req.body?.takeOver === true)) {
      res.status(409).json({
        code: "CASE_HELD",
        message: `${ticket.assignedToName || "Another agent"} is handling this case. Ask them to pass it to you.`,
        heldBy: ticket.assignedToName || "Another agent",
      });
      return;
    }
    const updated = await TicketService.assign(ticket.id, agent.id, agentActor(agent), agent.name, {
      previousName: heldBySomeoneElse ? ticket.assignedToName || "another agent" : null,
    });
    await auditLog(req, heldBySomeoneElse ? "SUPPORT_TAKE_OVER" : "SUPPORT_ASSIGN", "support_ticket", ticket.reference, {
      assignedTo: agent.id,
      previous: ticket.assignedToAdminId ?? null,
    });
    res.json({ ok: true, ticket: updated });
  });

  /*
   * Pass a case on: to a person, to a department's queue, or to a named person in a department.
   *
   *   { department }            back to that department's Unassigned queue, for whoever is free
   *   { adminId }               to that person, in the case's current department
   *   { department, adminId }   to that person in that department
   *
   * Only the agent holding the case can pass it (or a super admin). The person must work the
   * department the case ends up in, so a case can never sit with someone who cannot open it.
   */
  app.post("/api/admin/support/tickets/:reference/transfer", isAdminMiddleware, async (req: any, res) => {
    const reference = normaliseTicketReference(req.params.reference);
    const ticket = reference ? await TicketService.getByReference(reference) : null;
    if (!ticket) {
      res.status(404).json({ message: "Ticket not found" });
      return;
    }
    const agent = await caseAgent(req);
    if (!servesDepartment(agent, ticket.department)) {
      otherDepartmentResponse(res, ticket);
      return;
    }
    if (ticket.assignedToAdminId !== agent.id && !agent.isSuperAdmin) {
      notHeldResponse(res, ticket);
      return;
    }

    const rawDept = String(req.body?.department ?? "").trim().toUpperCase();
    if (rawDept && !isDeskDepartment(rawDept)) {
      res.status(400).json({ message: "Choose a department from the list." });
      return;
    }
    const targetId = String(req.body?.adminId ?? "").trim();
    if (!rawDept && !targetId) {
      res.status(400).json({ message: "Choose a department or a person to pass this case to." });
      return;
    }
    if (targetId && targetId === agent.id && !rawDept) {
      res.status(400).json({ message: "You already hold this case." });
      return;
    }
    const nextDepartment = rawDept ? (rawDept === DEFAULT_DESK_DEPARTMENT ? null : rawDept) : ticket.department ?? null;

    let target: { id: string; name: string } | null = null;
    if (targetId) {
      const account = await getStaffAccountById(targetId).catch(() => null);
      const roles = account ? normaliseRoles(account.roles) : [];
      const asAgent: DeskAgent | null = account
        ? { id: account.id, name: account.fullName, roles, department: account.department }
        : null;
      if (!account || account.status !== "ACTIVE" || !asAgent || !servesDepartment(asAgent, nextDepartment)) {
        res.status(400).json({
          code: "NOT_IN_DEPARTMENT",
          message: `That person doesn't work ${departmentLabel(nextDepartment)} cases.`,
        });
        return;
      }
      target = { id: account.id, name: account.fullName?.trim() || account.email };
    }

    const note = String(req.body?.note ?? "").trim().slice(0, 1000) || null;
    const updated = await TicketService.transfer(ticket.id, agentActor(agent), {
      department: nextDepartment,
      departmentLabel: departmentLabel(nextDepartment),
      departmentChanged: (nextDepartment ?? null) !== (ticket.department ?? null),
      to: target,
      note,
    });
    await auditLog(req, "SUPPORT_TRANSFER", "support_ticket", ticket.reference, {
      from: agent.id,
      to: target?.id ?? null,
      department: nextDepartment ?? DEFAULT_DESK_DEPARTMENT,
    });
    res.json({ ok: true, ticket: updated });
  });

  /** The departments and people a case or chat can be passed to. */
  app.get("/api/admin/support/agents", isAdminMiddleware, async (req: any, res) => {
    try {
      const me = getUserId(req);
      const rows = await db
        .select({
          id: staffAccounts.id,
          staffId: staffAccounts.staffId,
          fullName: staffAccounts.fullName,
          email: staffAccounts.email,
          roles: staffAccounts.roles,
          department: staffAccounts.department,
        })
        .from(staffAccounts)
        .where(eq(staffAccounts.status, "ACTIVE"));
      const agents = rows
        .map((r) => {
          const agent: DeskAgent = { id: r.id, name: r.fullName, roles: normaliseRoles(r.roles), department: r.department };
          return {
            id: r.id,
            staffId: r.staffId,
            name: r.fullName?.trim() || r.email,
            department: r.department,
            // Which queues this person can take a case into.
            departments: DESK_DEPARTMENTS.filter((d) => servesDepartment(agent, d)),
            isYou: r.id === me,
          };
        })
        .filter((a) => a.departments.length > 0)
        .sort((a, b) => a.name.localeCompare(b.name));
      res.json({
        agents,
        departments: DESK_DEPARTMENTS.map((d) => ({ key: d, label: departmentLabel(d) })),
      });
    } catch (e: any) {
      internalError(res, e);
    }
  });

  /**
   * Attach a transaction to a case that has none.
   *
   * The gap this closes was reported by comparing two real cases: one raised FROM a transaction
   * carried the reference, amount, provider ref and reconciliation state, and was "easier for admin
   * to tackle"; one raised from generic in-app support showed "no details", so an agent read
   * "the transfer did not go through" with no payment to check against.
   *
   * Ownership is verified inside `TicketService` against the customer's own wallets, so this cannot be
   * used to staple a stranger's payment to a case. It records evidence only — no status change, no
   * money — which is what keeps a complaint incapable of paying anybody.
   */
  app.post("/api/admin/support/tickets/:reference/attach-transaction", isAdminMiddleware, async (req: any, res) => {
    const held = await loadHeldCase(req, res);
    if (!held) return;
    const { ticket, agent } = held;
    /*
     * No customer, no ownership check possible. Refused rather than attached on trust: the whole
     * defence is that the transaction belongs to the person complaining, and with no account on the
     * case there is nothing to compare against. The console offers "link a customer" first for
     * exactly this reason.
     */
    if (!ticket.userId) {
      res.status(409).json({
        code: "NO_CUSTOMER_LINKED",
        message: "Link this case to a customer account first — a transaction can only be attached once there is an account to verify it against.",
      });
      return;
    }
    if (ticket.transactionId) {
      /*
       * Not an overwrite. Correcting a wrong attachment is a different decision from filling an empty
       * one, and replacing the evidence on a case somebody is working should not happen by accident.
       */
      res.status(409).json({
        code: "ALREADY_ATTACHED",
        message: `This case already references transaction ${ticket.transactionReference ?? `#${ticket.transactionId}`}.`,
      });
      return;
    }

    /*
     * ── BY REFERENCE, OR BY ID ──────────────────────────────────────────────
     *
     * `reference` is what the console now sends: the agent types the reference the customer quoted,
     * and no list of that customer's other payments is rendered anywhere. That was the correction —
     * *"don't add other of the customer's transactions, only that ticket's details"* — and typing a
     * reference is a stronger guarantee than a browsable list that happens to be closed by default.
     *
     * `transactionId` is kept because the transaction trace and Customer 360 legitimately hand over
     * an id they are already looking at, and because a ticket raised FROM a transaction arrives
     * pre-attached by id through the same service. Both paths end at the same ownership check.
     *
     * Resolution is scoped to this customer's own wallets in SQL — see
     * `TicketService.findTransactionByReference`. So an unknown reference and another customer's
     * reference are the same answer, which is what stops this being a way to test whether a
     * reference exists.
     */
    const rawReference = typeof req.body?.reference === "string" ? req.body.reference.trim() : "";
    let transactionId = Number(req.body?.transactionId);

    if (rawReference !== "") {
      const resolved = await TicketService.findTransactionByReference(ticket.userId, rawReference);
      if (!resolved) {
        /*
         * Deliberately the same 404 wording the ownership failure below uses. "No such reference" and
         * "not this customer's" must be indistinguishable, or the difference becomes a probe.
         */
        res.status(404).json({
          message: "That reference was not found on this customer's account.",
        });
        return;
      }
      transactionId = resolved;
    }

    if (!Number.isFinite(transactionId) || transactionId <= 0) {
      res.status(400).json({ message: "Enter the transaction reference to attach." });
      return;
    }

    /*
     * Named, not just id'd. The timeline entry this writes is read by whoever picks the case up next,
     * and "attached by an id" is not something a person can act on. Same resolution the priority and
     * assignment routes use.
     */
    const updated = await TicketService.attachTransactionToTicket({
      ticketId: ticket.id,
      userId: ticket.userId,
      transactionId,
      actor: agentActor(agent),
    });
    if (!updated) {
      /*
       * Deliberately does not distinguish "no such transaction" from "not this customer's". Saying
       * which would turn this into a way to test whether an arbitrary transaction id exists.
       */
      res.status(404).json({ message: "That transaction was not found on this customer's account." });
      return;
    }

    await auditLog(req, "SUPPORT_ATTACH_TRANSACTION", "support_ticket", ticket.reference, { transactionId });
    res.json({ ok: true, ticket: updated });
  });

  /** Associate a public complaint with a customer account. */
  app.post("/api/admin/support/tickets/:reference/link-customer", isAdminMiddleware, async (req: any, res) => {
    const held = await loadHeldCase(req, res);
    if (!held) return;
    const { ticket } = held;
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
