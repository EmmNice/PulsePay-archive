import type { Express } from "express";
import crypto from "crypto";

import { db } from "../../db.js";
import { users } from "@workspace/db";
import { eq } from "drizzle-orm";
import { notifyUser } from "../../notifications/notifyUser.js";
import { supportChatLimiter } from "../../security";
import { assistantReply, type AssistantTurn } from "./assistant.js";
import * as store from "./store.js";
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
    status: session.status,
    title: session.title,
    preview: session.preview,
    agentName: session.agentName,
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
    userId: session.userId,
    agentStaffId: session.agentStaffId,
  };
}

function customerMessage(message: store.ChatMessage) {
  const { authorStaffId: _privateStaffId, ...safe } = message;
  return safe;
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

async function notifyEscalated(userId: string, sessionId: number): Promise<void> {
  await notifyUser({
    userId,
    title: "Professional support requested",
    body: "Your chat is in the support queue. We’ll let you know when a team member joins.",
    type: "info",
    channelId: "general",
    data: { route: "support-chat", sessionId, status: "ESCALATION_PENDING" },
    actionType: "INTERNAL_ROUTE",
    actionTarget: `/support/chat/${sessionId}`,
    actionLabel: "Open chat",
    dedupeKey: `support-chat-escalated:${sessionId}`,
  });
}

async function notifyTakenOver(session: store.ChatSession): Promise<void> {
  await notifyUser({
    userId: session.userId,
    title: "A support specialist joined",
    body: `${session.agentName ?? "A support specialist"} has joined your chat.`,
    type: "info",
    channelId: "general",
    data: { route: "support-chat", sessionId: session.id, status: "HUMAN_ACTIVE" },
    actionType: "INTERNAL_ROUTE",
    actionTarget: `/support/chat/${session.id}`,
    actionLabel: "Open chat",
    dedupeKey: `support-chat-takeover:${session.id}:${session.claimedAt ?? "claimed"}`,
  });
}

export function registerLiveChatRoutes(app: Express, deps: Deps): void {
  const { isAuthenticated, isSupportAdmin, getUserId, auditLog } = deps;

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
        const { message, deduped } = await store.appendMessage({
          sessionId: initial.id,
          author: "customer",
          text,
          clientToken: String(req.body?.clientToken ?? "").trim() || null,
        });
        let current = (await store.sessionById(initial.id))!;
        if (deduped || current.status !== "AI_ACTIVE") {
          res.json({ message: customerMessage(message), session: customerSession(current), deduped: deduped || undefined });
          return;
        }

        // Re-read immediately before invoking AI. Persistence independently refuses assistant output
        // unless the row is still AI_ACTIVE, closing the race with a concurrent escalation.
        current = (await store.sessionById(initial.id))!;
        if (current.status !== "AI_ACTIVE") {
          res.json({ message: customerMessage(message), session: customerSession(current) });
          return;
        }
        const [user] = await db.select().from(users).where(eq(users.id, initial.userId));
        if (!user) return void res.status(404).json({ message: "Account not found" });
        const historyMessages = await store.messagesSince(initial.id, 0);
        const history = turnsFor(historyMessages);
        const outcome = await assistantReply({ user, message: text, history: history.slice(0, -1) });

        let replyPersisted = false;
        if (!outcome.degraded) {
          try {
            await store.appendMessage({
              sessionId: initial.id,
              author: "assistant",
              text: outcome.reply,
              authorName: "PulsePay Support",
            });
            replyPersisted = true;
          } catch (error) {
            if (!(error instanceof store.ChatStateError && error.code === "INVALID_CHAT_STATE")) throw error;
          }
        }

        let escalationCreated = false;
        if (outcome.handover && replyPersisted) {
          const dossier = await store.createEscalation(initial.id, {
            category: "general",
            referenceAvailable: false,
            issueDescription: text,
            troubleshootingContext: history
              .slice(-6)
              .map((turn) => `${turn.role}: ${turn.text}`)
              .join("\n"),
            summary: outcome.reply || null,
            missingInformation: null,
            reason: "AI requested professional support",
            priority: "NORMAL",
          });
          if (dossier) {
            current = dossier.session;
            escalationCreated = dossier.created;
            if (dossier.created) await notifyEscalated(initial.userId, initial.id);
          }
        } else {
          current = (await store.sessionById(initial.id))!;
        }

        res.json({
          message: customerMessage(message),
          reply: replyPersisted ? outcome.reply : undefined,
          degraded: outcome.degraded || undefined,
          handover: escalationCreated,
          session: customerSession(current),
        });
      } catch (err: any) {
        if (sendStateError(res, err)) return;
        console.error("[LiveChat] customer send failed:", err?.message);
        res.status(500).json({ message: "Could not send that message." });
      }
    },
  );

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
      const [sessions, counts] = await Promise.all([store.agentQueue(), store.queueCounts()]);
      res.json({
        sessions: sessions.map((s) => ({
          ...staffSession(s),
          escalation: s.escalation,
          unreadFromCustomer: s.unreadFromCustomer,
        })),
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
      const session = Number.isInteger(id) ? await store.sessionById(id) : null;
      if (!session) return void res.status(404).json({ message: "Unknown conversation." });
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
      if (!Number.isInteger(id)) return void res.status(404).json({ message: "Unknown conversation." });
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
      await notifyTakenOver(taken.session);
      await auditLog(req, "SUPPORT_LIVE_CHAT_TAKEOVER", "support_chat_session", String(id), {
        sessionId: id,
        assignedStaffId: staff.id,
      });
      res.json({ session: staffSession(taken.session), escalation: taken.escalation });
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
      if (!Number.isInteger(id)) return void res.status(404).json({ message: "Unknown conversation." });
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
      if (!Number.isInteger(id)) return void res.status(404).json({ message: "Unknown conversation." });
      const staff = staffIdentity(req);
      const resolved = await store.resolveSession(id, staff.id, staff.name, {
        code: String(req.body?.resolutionCode ?? "").trim() || null,
        notes: String(req.body?.resolutionNotes ?? "").trim() || null,
      });
      await auditLog(req, "SUPPORT_LIVE_CHAT_RESOLVE", "support_chat_session", String(id), { sessionId: id });
      res.json({ session: staffSession(resolved), escalation: await store.escalationForSession(id) });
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
      if (!Number.isInteger(id)) return void res.status(404).json({ message: "Unknown conversation." });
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

  app.post("/api/admin/support/live/:id/ticket", isSupportAdmin, async (req: any, res) => {
    const id = Number.parseInt(String(req.params.id), 10);
    const session = Number.isInteger(id) ? await store.sessionById(id) : null;
    if (!session) return void res.status(404).json({ message: "Unknown conversation." });
    const staff = staffIdentity(req);
    const ticket = mintTicket("staff", staff.id, session.id);
    if (!ticket) return void res.status(503).json({ code: "REALTIME_UNAVAILABLE", message: "Live updates are unavailable." });
    res.json({ ticket, expiresInMs: 30_000 });
  });
}

export function newClientToken(): string {
  return crypto.randomUUID();
}
