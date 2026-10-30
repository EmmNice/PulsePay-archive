import type { Express } from "express";
import crypto from "crypto";

import { db } from "../../db.js";
import { users } from "@workspace/db";
import { eq } from "drizzle-orm";
import { supportChatLimiter } from "../../security";
import type { AssistantTurn } from "./assistant.js";
import { customerStateContract } from "./contract.js";
import { collectFromCustomer, customerTriage, withHandoverReason } from "./triage.js";
import { drainSupportNotificationIntents } from "./notificationWorker.js";
import { processSupportTurn } from "./workflow.js";
import * as store from "./store.js";
import {
  DEFAULT_DESK_DEPARTMENT,
  departmentLabel,
  deskScope,
  isDeskDepartment,
  isSuperAdminAgent,
  servesDepartment,
  type DeskAgent,
} from "../departments.js";
import { getStaffAccountById } from "../../staff/staffAccounts.js";
import { normaliseRoles } from "../../staff/staffPermissions.js";
import { mintQueueTicket, mintTicket } from "./ticket.js";

interface Deps {
  isAuthenticated: any;
  isSupportAdmin: any;
  getUserId: (req: any) => string;
  auditLog: (
    req: any,
    action: string,
    targetType: string,
    targetId: string,
    details?: any,
  ) => Promise<void> | void;
  processTurn?: typeof processSupportTurn;
  afterTurnProcessed?: () => Promise<void> | void;
}

const MODEL_TURNS = 12;
const MAX_MESSAGE_CHARS = 5000;

function turnsFor(messages: store.ChatMessage[]): AssistantTurn[] {
  return messages
    .filter((m) => m.author === "customer" || m.author === "assistant")
    .slice(-MODEL_TURNS)
    .map((m) => ({ role: m.author === "customer" ? ("user" as const) : ("assistant" as const), text: m.text }));
}

function customerSession(session: store.ChatSession) {
  return {
    id: session.id,
    ...customerStateContract(session.status),
    title: session.title,
    preview: session.preview,
    triage: customerTriage(session.triageState),
    agentName: session.agentName,
    agentPhotoUrl: session.agentPhotoUrl ?? null,
    waitingSince: session.waitingSince,
    claimedAt: session.claimedAt,
    closedAt: session.closedAt,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
}

function staffSession(session: store.ChatSession) {
  return {
    ...customerSession(session),
    status: session.status,
    state: session.status,
    userId: session.userId,
    agentStaffId: session.agentStaffId,
    department: session.department ?? DEFAULT_DESK_DEPARTMENT,
    departmentLabel: departmentLabel(session.department),
  };
}

function customerMessage(message: store.ChatMessage) {
  const { authorStaffId: _privateStaffId, ...safe } = message;
  return safe;
}

/** The signed-in agent as the department rules see them (support/departments.ts). */
function deskAgentOf(req: any): DeskAgent {
  return {
    id: String(req.staff?.id ?? ""),
    name: String(req.staff?.fullName ?? ""),
    roles: req.staff?.roles ?? [],
    department: req.staff?.department ?? null,
  };
}

/** A chat with a department is closed to everyone outside it. Answers false after replying 403. */
async function chatInReach(req: any, res: any, id: number): Promise<store.ChatSession | null> {
  const session = Number.isInteger(id) ? await store.sessionById(id) : null;
  if (!session) {
    res.status(404).json({ message: "Unknown conversation." });
    return null;
  }
  if (!servesDepartment(deskAgentOf(req), session.department)) {
    res.status(403).json({
      code: "CHAT_OTHER_DEPARTMENT",
      message: `This chat is with ${departmentLabel(session.department)}. Only that department can open it.`,
    });
    return null;
  }
  return session;
}

function staffIdentity(req: any): { id: string; name: string } {
  const id = String(req.staff?.id ?? "").trim();
  const name = String(req.staff?.fullName ?? "").trim();
  if (!id || !name) throw new Error("Authenticated staff identity is unavailable.");
  return { id, name };
}

function sendStateError(res: any, error: unknown): boolean {
  if (!(error instanceof store.ChatStateError)) return false;
  const status = error.code === "CHAT_NOT_FOUND" ? 404 : error.code === "NOT_CHAT_OWNER" ? 403 : 409;
  res.status(status).json({ code: error.code, message: error.message });
  return true;
}

export function registerLiveChatRoutes(app: Express, deps: Deps): void {
  const { isAuthenticated, isSupportAdmin, getUserId, auditLog } = deps;
  const runSupportTurn = deps.processTurn ?? processSupportTurn;

  async function ownedSession(req: any, res: any): Promise<store.ChatSession | null> {
    const id = Number.parseInt(String(req.params.id), 10);
    if (!Number.isInteger(id)) {
      res.status(400).json({ message: "Unknown conversation." });
      return null;
    }
    const session = await store.sessionById(id);
    if (!session || session.userId !== getUserId(req)) {
      res.status(404).json({ message: "Unknown conversation." });
      return null;
    }
    return session;
  }

  app.get("/api/support/chat/sessions", isAuthenticated, async (req: any, res) => {
    try {
      const sessions = await store.sessionsFor(getUserId(req));
      res.json({ sessions: sessions.map(customerSession) });
    } catch (err: any) {
      console.error("[LiveChat] list failed:", err?.message);
      res.status(500).json({ message: "Could not load your chats." });
    }
  });

  app.post("/api/support/chat/sessions", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const session = req.body?.fresh === true
        ? await store.startNewSessionFor(userId)
        : await store.openSessionFor(userId);
      res.json({ session: customerSession(session) });
    } catch (err: any) {
      console.error("[LiveChat] open failed:", err?.message);
      res.status(500).json({ message: "Could not open a chat." });
    }
  });

  app.get("/api/support/chat/sessions/:id", isAuthenticated, async (req: any, res) => {
    const session = await ownedSession(req, res);
    if (!session) return;
    try {
      const sinceRaw = Number.parseInt(String(req.query.sinceSeq ?? "0"), 10);
      const messages = await store.messagesSince(session.id, Number.isFinite(sinceRaw) && sinceRaw > 0 ? sinceRaw : 0);
      res.json({ session: customerSession(session), messages: messages.map(customerMessage) });
    } catch (err: any) {
      console.error("[LiveChat] read failed:", err?.message);
      res.status(500).json({ message: "Could not load that chat." });
    }
  });

  app.post(
    "/api/support/chat/sessions/:id/messages",
    isAuthenticated,
    supportChatLimiter,
    async (req: any, res) => {
      const initial = await ownedSession(req, res);
      if (!initial) return;
      const text = String(req.body?.text ?? "").trim();
      if (!text) return void res.status(400).json({ message: "Type a message first." });
      if (text.length > MAX_MESSAGE_CHARS) {
        return void res.status(400).json({ message: "Message is too long — please keep it under 5,000 characters." });
      }

      try {
        const clientToken = String(req.body?.clientToken ?? "").trim();
        if (!clientToken) {
          return void res.status(400).json({ code: "CLIENT_TOKEN_REQUIRED", message: "A client token is required." });
        }
        const { turn, deduped } = await store.appendCustomerTurn({
          sessionId: initial.id,
          text,
          clientToken,
        });

        const respond = async (result: store.CustomerTurnResult, replayed = false) => {
          const current = (await store.sessionById(initial.id))!;
          res.json({
            message: customerMessage(turn.message),
            reply: result.reply,
            degraded: result.degraded || undefined,
            handover: result.handover === true,
            session: customerSession(current),
            deduped: replayed || undefined,
          });
        };

        if (turn.state === "COMPLETED" && turn.result) {
          await respond(turn.result, true);
          return;
        }

        const claimId = crypto.randomUUID();
        let claimed = await store.claimCustomerTurn(turn.id, claimId);
        if (!claimed) {
          // A concurrent request owns this logical turn. Wait briefly for its durable result rather
          // than launching a second assistant/escalation path.
          for (let attempt = 0; attempt < 100; attempt += 1) {
            await new Promise((resolve) => setTimeout(resolve, 25));
            const observed = await store.customerTurnById(turn.id);
            if (observed?.state === "COMPLETED" && observed.result) {
              await respond(observed.result, true);
              return;
            }
          }
          return void res.status(202).json({
            processing: true,
            message: customerMessage(turn.message),
            session: customerSession((await store.sessionById(initial.id))!),
            deduped: deduped || undefined,
          });
        }

        const claimHeartbeat = setInterval(() => {
          void store.renewCustomerTurnClaim(turn.id, claimId).catch((error) =>
            console.warn(`[LiveChat] could not renew turn ${turn.id}: ${error?.message}`),
          );
        }, 15_000);
        claimHeartbeat.unref?.();
        try {
          let current = (await store.sessionById(initial.id))!;
          let result: store.CustomerTurnResult = {};
          if (current.status !== "HUMAN_ACTIVE" && current.status !== "RESOLVED") {
            const [user] = await db.select().from(users).where(eq(users.id, initial.userId));
            if (!user) throw new Error("Account not found");
            const historyMessages = await store.messagesSince(initial.id, 0);
            const responseToken = `${clientToken}:assistant`;
            const outcome = await runSupportTurn({
              sessionId: initial.id,
              user,
              message: claimed.message.text,
              history: turnsFor(historyMessages).slice(0, -1),
              responseClientToken: responseToken,
            });
            const persistedReply = outcome.reply
              ?? (await store.messageByClientToken(initial.id, responseToken))?.text;
            const escalation = outcome.escalationCreated ? null : await store.escalationForSession(initial.id);
            const recoveredHandover = Boolean(
              persistedReply && escalation
              && new Date(escalation.createdAt).getTime() >= new Date(claimed.message.createdAt).getTime(),
            );
            result = {
              reply: persistedReply ?? undefined,
              degraded: outcome.degraded || undefined,
              handover: outcome.escalationCreated || recoveredHandover,
            };
            await deps.afterTurnProcessed?.();
          }
          await store.completeCustomerTurn(turn.id, claimId, result);
          void drainSupportNotificationIntents().catch((error) =>
            console.warn(`[LiveChat] notification fast-path failed: ${error?.message}`),
          );
          await respond(result, deduped);
        } catch (error) {
          await store.releaseCustomerTurn(turn.id, claimId, error);
          throw error;
        } finally {
          clearInterval(claimHeartbeat);
        }
      } catch (err: any) {
        if (sendStateError(res, err)) return;
        console.error("[LiveChat] customer send failed:", err?.message);
        res.status(500).json({ message: "Could not send that message." });
      }
    },
  );

  /*
   * The "talk to a person" form. When the customer asks for a human, the app shows a short form
   * (email, account number, what happened, optional reference). Submitting it fills the dossier
   * the queue needs in one step and places the chat in the professional support queue, instead of
   * walking the customer through five questions.
   */
  app.post("/api/support/chat/sessions/:id/handover-form", isAuthenticated, supportChatLimiter, async (req: any, res) => {
    const session = await ownedSession(req, res);
    if (!session) return;
    try {
      const email = String(req.body?.email ?? "").trim().slice(0, 200);
      const accountNumber = String(req.body?.accountNumber ?? "").replace(/\D/g, "");
      const whatHappened = String(req.body?.whatHappened ?? "").trim().slice(0, 1500);
      const reference = String(req.body?.reference ?? "").trim().slice(0, 80);
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
        return void res.status(400).json({ code: "EMAIL_INVALID", message: "Enter the email address on your PulsePay account." });
      }
      if (accountNumber.length !== 10) {
        return void res.status(400).json({ code: "ACCOUNT_NUMBER_INVALID", message: "Enter your 10-digit PulsePay account number." });
      }
      if (whatHappened.length < 8) {
        return void res.status(400).json({ code: "DESCRIPTION_REQUIRED", message: "Tell us briefly what happened." });
      }
      if (session.status === "ESCALATION_PENDING" || session.status === "HUMAN_ACTIVE") {
        return void res.json({ session: customerSession(session), alreadyQueued: true });
      }
      if (session.status !== "AI_ACTIVE") {
        return void res.status(409).json({ code: "CHAT_CLOSED", message: "This chat has ended. Start a new one to reach the team." });
      }

      await store.updateTriage(session.id, (current) => {
        let next = collectFromCustomer(current, whatHappened);
        if (reference) next = collectFromCustomer(next, `reference ${reference}`);
        return withHandoverReason(
          {
            ...next,
            humanRequested: true,
            category: next.category ?? "other",
            description: `${whatHappened} (Contact email: ${email}. Account number: ${accountNumber}.)`,
            referenceDisposition: next.referenceDisposition === "unknown" ? "unavailable" : next.referenceDisposition,
            troubleshooting: next.troubleshooting.length ? next.troubleshooting : ["Customer asked for a person and filled in the support form"],
            expectedResolution: next.expectedResolution ?? "Speak to a support specialist",
          },
          "Customer asked for a person and filled in the support form",
        );
      }, ["AI_ACTIVE"]);

      const reply =
        "Thanks, I've passed your details to our support team. Someone will reply in this chat shortly.";
      const dossier = await store.createEscalation(session.id, reply, `handover-form:${session.id}`);
      void drainSupportNotificationIntents().catch(() => {});
      const current = (await store.sessionById(session.id))!;
      res.json({ session: customerSession(current), reply: dossier?.created ? reply : null, handover: true });
    } catch (err: any) {
      if (sendStateError(res, err)) return;
      console.error("[LiveChat] handover form failed:", err?.message);
      res.status(500).json({ message: "Could not send your details. Please try again." });
    }
  });

  // Kept for old clients. Handover remains backend/assistant-led; this endpoint never creates one.
  app.post("/api/support/chat/sessions/:id/request-agent", isAuthenticated, async (req: any, res) => {
    const session = await ownedSession(req, res);
    if (!session) return;
    res.status(409).json({
      code: "HANDOFF_IS_ASSISTANT_LED",
      message: "Tell PulsePay Support what you need and it will escalate when professional support is required.",
      session: customerSession(session),
    });
  });

  app.post("/api/support/chat/sessions/:id/ticket", isAuthenticated, async (req: any, res) => {
    const session = await ownedSession(req, res);
    if (!session) return;
    const ticket = mintTicket("customer", session.userId, session.id);
    if (!ticket) return void res.status(503).json({ code: "REALTIME_UNAVAILABLE", message: "Live updates are unavailable." });
    res.json({ ticket, expiresInMs: 30_000 });
  });

  app.get("/api/admin/support/live", isSupportAdmin, async (req: any, res) => {
    try {
      const staff = staffIdentity(req);
      await store.touchAgentPresence(staff.id, staff.name);
      // Each agent sees the chats in the departments they work; super admins see every queue.
      const scope = deskScope(deskAgentOf(req));
      const [sessions, counts] = await Promise.all([store.agentQueue(100, scope), store.queueCounts(scope)]);
      res.json({
        sessions,
        counts,
      });
    } catch (err: any) {
      console.error("[LiveChat] queue failed:", err?.message);
      res.status(500).json({ message: err?.message || "Could not load the live queue." });
    }
  });

  app.get("/api/admin/support/live/:id", isSupportAdmin, async (req: any, res) => {
    try {
      const id = Number.parseInt(String(req.params.id), 10);
      const session = await chatInReach(req, res, id);
      if (!session) return;
      const sinceRaw = Number.parseInt(String(req.query.sinceSeq ?? "0"), 10);
      const [messages, escalation, customerRows] = await Promise.all([
        store.messagesSince(session.id, Number.isFinite(sinceRaw) && sinceRaw > 0 ? sinceRaw : 0),
        store.escalationForSession(session.id),
        db.select().from(users).where(eq(users.id, session.userId)),
      ]);
      const customer = customerRows[0];
      res.json({
        session: staffSession(session),
        escalation,
        messages,
        customer: customer ? {
          id: customer.id,
          name: [customer.firstName, customer.lastName].filter(Boolean).join(" ").trim() || null,
          email: customer.email,
          // In full: the agent may need to read the number back to the customer.
          phone: customer.phone ?? null,
          kycTier: (customer as any).kycTier ?? null,
        } : null,
      });
    } catch (err: any) {
      console.error("[LiveChat] agent read failed:", err?.message);
      res.status(500).json({ message: "Could not load that conversation." });
    }
  });

  const takeover = async (req: any, res: any) => {
    try {
      const id = Number.parseInt(String(req.params.id), 10);
      if (!(await chatInReach(req, res, id))) return;
      const staff = staffIdentity(req);
      const taken = await store.takeOverSession(id, staff.id, staff.name);
      if (!taken) {
        const session = await store.sessionById(id);
        if (!session) return void res.status(404).json({ message: "Unknown conversation." });
        return void res.status(409).json({
          code: "TAKEOVER_CONFLICT",
          message: session.status === "HUMAN_ACTIVE"
            ? "Another staff member has already taken over this chat."
            : "This chat is not waiting for takeover.",
          session: staffSession(session),
        });
      }
      if (!taken.deduped) {
        void drainSupportNotificationIntents().catch((error) =>
          console.warn(`[LiveChat] notification fast-path failed: ${error?.message}`),
        );
        await auditLog(req, "SUPPORT_LIVE_CHAT_TAKEOVER", "support_chat_session", String(id), {
          sessionId: id,
          assignedStaffId: staff.id,
        });
      }
      res.json({ session: staffSession(taken.session), escalation: taken.escalation, deduped: taken.deduped || undefined });
    } catch (err: any) {
      console.error("[LiveChat] takeover failed:", err?.message);
      res.status(500).json({ message: err?.message || "Could not take over that conversation." });
    }
  };

  app.post("/api/admin/support/live/:id/takeover", isSupportAdmin, takeover);
  // Temporary compatibility for the existing admin build. Semantics are identical and explicit.
  app.post("/api/admin/support/live/:id/claim", isSupportAdmin, takeover);

  app.post("/api/admin/support/live/:id/messages", isSupportAdmin, async (req: any, res) => {
    try {
      const id = Number.parseInt(String(req.params.id), 10);
      if (!(await chatInReach(req, res, id))) return;
      const text = String(req.body?.text ?? "").trim();
      if (!text) return void res.status(400).json({ message: "Write a message first." });
      if (text.length > MAX_MESSAGE_CHARS) return void res.status(400).json({ message: "Message is too long." });
      const staff = staffIdentity(req);
      const { message, deduped } = await store.appendMessage({
        sessionId: id,
        author: "agent",
        text,
        authorStaffId: staff.id,
        authorName: staff.name,
        clientToken: String(req.body?.clientToken ?? "").trim() || null,
      });
      if (!deduped) {
        await auditLog(req, "SUPPORT_LIVE_CHAT_REPLY", "support_chat_session", String(id), { sessionId: id, seq: message.seq });
      }
      res.json({ message, deduped });
    } catch (err: any) {
      if (sendStateError(res, err)) return;
      console.error("[LiveChat] agent send failed:", err?.message);
      res.status(500).json({ message: "Could not send that message." });
    }
  });

  const resolve = async (req: any, res: any) => {
    try {
      const id = Number.parseInt(String(req.params.id), 10);
      if (!(await chatInReach(req, res, id))) return;
      const staff = staffIdentity(req);
      const resolved = await store.resolveSession(id, staff.id, staff.name, {
        code: String(req.body?.resolutionCode ?? "").trim() || null,
        notes: String(req.body?.resolutionNotes ?? "").trim() || null,
      });
      if (!(resolved as store.ChatSession & { deduped?: boolean }).deduped) {
        await auditLog(req, "SUPPORT_LIVE_CHAT_RESOLVE", "support_chat_session", String(id), { sessionId: id });
      }
      res.json({
        session: staffSession(resolved),
        escalation: await store.escalationForSession(id),
        deduped: (resolved as store.ChatSession & { deduped?: boolean }).deduped || undefined,
      });
    } catch (err: any) {
      if (sendStateError(res, err)) return;
      console.error("[LiveChat] resolve failed:", err?.message);
      res.status(500).json({ message: "Could not resolve that conversation." });
    }
  };
  app.post("/api/admin/support/live/:id/resolve", isSupportAdmin, resolve);
  app.post("/api/admin/support/live/:id/close", isSupportAdmin, resolve);

  app.post("/api/admin/support/live/:id/release", isSupportAdmin, async (req: any, res) => {
    try {
      const id = Number.parseInt(String(req.params.id), 10);
      if (!(await chatInReach(req, res, id))) return;
      const staff = staffIdentity(req);
      const released = await store.releaseSession(id, staff.id);
      await auditLog(req, "SUPPORT_LIVE_CHAT_RELEASE", "support_chat_session", String(id), { sessionId: id });
      res.json({ session: staffSession(released), escalation: await store.escalationForSession(id) });
    } catch (err: any) {
      if (sendStateError(res, err)) return;
      console.error("[LiveChat] release failed:", err?.message);
      res.status(500).json({ message: "Could not release that conversation." });
    }
  });

  app.post("/api/admin/support/live/ticket", isSupportAdmin, async (req: any, res) => {
    const staff = staffIdentity(req);
    const ticket = mintQueueTicket(staff.id);
    if (!ticket) return void res.status(503).json({ code: "REALTIME_UNAVAILABLE", message: "Live updates are unavailable." });
    res.json({ ticket, audience: "support_queue", expiresInMs: 30_000 });
  });

  /*
   * Pass a live chat to a person or a department, like a case. Only the agent in the chat can do it
   * (or a super admin), and the person must work the department the chat ends up in.
   */
  app.post("/api/admin/support/live/:id/transfer", isSupportAdmin, async (req: any, res) => {
    try {
      const id = Number.parseInt(String(req.params.id), 10);
      const session = await chatInReach(req, res, id);
      if (!session) return;
      const me = deskAgentOf(req);
      const rawDept = String(req.body?.department ?? "").trim().toUpperCase();
      if (rawDept && !isDeskDepartment(rawDept)) return void res.status(400).json({ message: "Choose a department from the list." });
      const targetId = String(req.body?.adminId ?? "").trim();
      if (!rawDept && !targetId) {
        return void res.status(400).json({ message: "Choose a department or a person to pass this chat to." });
      }
      const department = rawDept ? (rawDept === DEFAULT_DESK_DEPARTMENT ? null : rawDept) : session.department;
      let to: { id: string; name: string } | null = null;
      if (targetId) {
        if (targetId === me.id) return void res.status(400).json({ message: "You are already in this chat." });
        const account = await getStaffAccountById(targetId).catch(() => null);
        const target: DeskAgent | null = account
          ? { id: account.id, name: account.fullName, roles: normaliseRoles(account.roles), department: account.department }
          : null;
        if (!account || account.status !== "ACTIVE" || !target || !servesDepartment(target, department)) {
          return void res.status(400).json({
            code: "NOT_IN_DEPARTMENT",
            message: `That person doesn't work ${departmentLabel(department)} chats.`,
          });
        }
        to = { id: account.id, name: account.fullName?.trim() || account.email };
      }
      const moved = await store.transferSession(id, me.id, {
        department,
        departmentLabel: departmentLabel(department),
        to,
        override: isSuperAdminAgent(me),
      });
      await auditLog(req, "SUPPORT_LIVE_CHAT_TRANSFER", "support_chat_session", String(id), {
        sessionId: id,
        to: to?.id ?? null,
        department: department ?? DEFAULT_DESK_DEPARTMENT,
      });
      res.json({ session: staffSession(moved), escalation: await store.escalationForSession(id) });
    } catch (err: any) {
      if (sendStateError(res, err)) return;
      console.error("[LiveChat] transfer failed:", err?.message);
      res.status(500).json({ message: "Could not pass that chat on." });
    }
  });

  app.post("/api/admin/support/live/:id/ticket", isSupportAdmin, async (req: any, res) => {
    const id = Number.parseInt(String(req.params.id), 10);
    const session = await chatInReach(req, res, id);
    if (!session) return;
    const staff = staffIdentity(req);
    const ticket = mintTicket("staff", staff.id, session.id);
    if (!ticket) return void res.status(503).json({ code: "REALTIME_UNAVAILABLE", message: "Live updates are unavailable." });
    res.json({ ticket, expiresInMs: 30_000 });
  });
}

export function newClientToken(): string {
  return crypto.randomUUID();
}
