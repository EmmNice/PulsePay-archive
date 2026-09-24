import type { Express } from "express";
import crypto from "crypto";

import { db } from "../../db.js";
import { users } from "@workspace/db";
import { eq } from "drizzle-orm";
import { supportChatLimiter } from "../../security";
import { assistantReply, type AssistantTurn } from "./assistant.js";
import { publishStatus } from "./hub.js";
import * as store from "./store.js";
import { mintTicket } from "./ticket.js";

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

function wireSession(session: store.ChatSession) {
  return {
    id: session.id,
    status: session.status,
    title: session.title,
    preview: session.preview,
    agentName: session.agentName ? "PulsePay Support" : null,
    waitingSince: session.waitingSince,
    closedAt: session.closedAt,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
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
      res.json({ sessions: sessions.map(wireSession) });
    } catch (err: any) {
      console.error("[LiveChat] list failed:", err?.message);
      res.status(500).json({ message: "Could not load your chats." });
    }
  });

  app.post("/api/support/chat/sessions", isAuthenticated, async (req: any, res) => {
    try {
      const session = await store.openSessionFor(getUserId(req));
      res.json({ session: wireSession(session) });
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
      const messages = await store.messagesSince(
        session.id,
        Number.isFinite(sinceRaw) && sinceRaw > 0 ? sinceRaw : 0,
      );
      res.json({ session: wireSession(session), messages });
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
      const session = await ownedSession(req, res);
      if (!session) return;

      const text = String(req.body?.text ?? "").trim();
      if (!text) {
        res.status(400).json({ message: "Type a message first." });
        return;
      }
      if (text.length > MAX_MESSAGE_CHARS) {
        res.status(400).json({ message: "Message is too long — please keep it under 5,000 characters." });
        return;
      }
      if (session.status === "CLOSED") {
        res.status(409).json({
          code: "CHAT_CLOSED",
          message: "This chat has been closed. Start a new one and we'll pick it up there.",
        });
        return;
      }

      try {
        const clientToken = String(req.body?.clientToken ?? "").trim() || null;
        const { message, deduped } = await store.appendMessage({
          sessionId: session.id,
          author: "customer",
          text,
          clientToken,
        });

        if (deduped) {
          res.json({ message, session: wireSession(session), deduped: true });
          return;
        }

        if (session.status !== "AI") {
          res.json({ message, session: wireSession(session) });
          return;
        }

        const [user] = await db.select().from(users).where(eq(users.id, session.userId));
        if (!user) {
          res.status(404).json({ message: "Account not found" });
          return;
        }

        const history = turnsFor(await store.messagesSince(session.id, 0));
        const outcome = await assistantReply({
          user,
          message: text,
          history: history.slice(0, -1),
        });

        if (!outcome.degraded) {
          await store.appendMessage({
            sessionId: session.id,
            author: "assistant",
            text: outcome.reply,
            authorName: "PulsePay Support",
          });
        }

        let current = session;
        if (outcome.handover) {
          const waiting = await store.requestAgent(session.id);
          if (waiting) current = waiting;
          await store.appendMessage({
            sessionId: session.id,
            author: "system",
            text: "You're being connected to a member of our team. They'll join this chat shortly.",
          });
          const assigned = await store.autoAssign(session.id).catch((e) => {
            console.error("[LiveChat] auto-assign failed:", e?.message);
            return null;
          });
          if (assigned) {
            current = assigned;
            await store.appendMessage({
              sessionId: session.id,
              author: "system",
              text: "A member of our team has joined the chat.",
            });
          }
          await publishStatus(session.id);
        }

        res.json({
          message,
          reply: outcome.reply,
          degraded: outcome.degraded || undefined,
          handover: outcome.handover,
          session: wireSession(current),
        });
      } catch (err: any) {
        console.error("[LiveChat] customer send failed:", err?.message);
        res.status(500).json({ message: "Could not send that message." });
      }
    },
  );

  app.post("/api/support/chat/sessions/:id/request-agent", isAuthenticated, async (req: any, res) => {
    const session = await ownedSession(req, res);
    if (!session) return;
    if (session.status === "CLOSED") {
      res.status(409).json({ code: "CHAT_CLOSED", message: "This chat has been closed." });
      return;
    }
    try {
      const updated = await store.requestAgent(session.id);
      let current = updated ?? session;
      if (session.status === "AI" && updated?.status === "WAITING_AGENT") {
        await store.appendMessage({
          sessionId: session.id,
          author: "system",
          text: "You're being connected to a member of our team. They'll join this chat shortly.",
        });
        const assigned = await store.autoAssign(session.id).catch((e) => {
          console.error("[LiveChat] auto-assign failed:", e?.message);
          return null;
        });
        if (assigned) {
          current = assigned;
          await store.appendMessage({
            sessionId: session.id,
            author: "system",
            text: "A member of our team has joined the chat.",
          });
        }
        await publishStatus(session.id);
      }
      res.json({ session: wireSession(current) });
    } catch (err: any) {
      console.error("[LiveChat] request-agent failed:", err?.message);
      res.status(500).json({ message: "Could not reach the team just now." });
    }
  });

  app.post("/api/support/chat/sessions/:id/ticket", isAuthenticated, async (req: any, res) => {
    const session = await ownedSession(req, res);
    if (!session) return;
    const ticket = mintTicket("customer", session.userId, session.id);
    if (!ticket) {
      res.status(503).json({ code: "REALTIME_UNAVAILABLE", message: "Live updates are unavailable." });
      return;
    }
    res.json({ ticket, expiresInMs: 30_000 });
  });

  app.get("/api/admin/support/live", isSupportAdmin, async (req: any, res) => {
    try {
      const staffId = String(req.staff?.staffAccountId ?? req.staff?.id ?? getUserId(req));
      const staffName = req.staff?.fullName ?? req.staff?.name ?? "PulsePay Support";
      await store.touchAgentPresence(staffId, staffName);

      try {
        for (const released of await store.releaseAbandoned()) {
          await publishStatus(released);
        }
      } catch (releaseErr: any) {
        console.error("[LiveChat] releasing abandoned chats failed:", releaseErr?.message);
      }

      const [sessions, counts] = await Promise.all([store.agentQueue(), store.queueCounts()]);
      res.json({
        sessions: sessions.map((s) => ({
          ...wireSession(s),
          agentStaffId: s.agentStaffId,
          agentRealName: s.agentName,
          unreadFromCustomer: s.unreadFromCustomer,
        })),
        counts,
      });
    } catch (err: any) {
      console.error("[LiveChat] queue failed:", err?.message);
      res.status(500).json({ message: "Could not load the live queue." });
    }
  });

  app.get("/api/admin/support/live/:id", isSupportAdmin, async (req: any, res) => {
    try {
      const id = Number.parseInt(String(req.params.id), 10);
      const session = Number.isInteger(id) ? await store.sessionById(id) : null;
      if (!session) {
        res.status(404).json({ message: "Unknown conversation." });
        return;
      }
      const sinceRaw = Number.parseInt(String(req.query.sinceSeq ?? "0"), 10);
      const [messages, customerRows] = await Promise.all([
        store.messagesSince(session.id, Number.isFinite(sinceRaw) && sinceRaw > 0 ? sinceRaw : 0),
        db.select().from(users).where(eq(users.id, session.userId)),
      ]);
      const customer = customerRows[0];
      res.json({
        session: { ...wireSession(session), agentStaffId: session.agentStaffId },
        messages,
        customer: customer
          ? {
              id: customer.id,
              name: [customer.firstName, customer.lastName].filter(Boolean).join(" ").trim() || null,
              email: customer.email,
              kycTier: (customer as any).kycTier ?? null,
            }
          : null,
      });
    } catch (err: any) {
      console.error("[LiveChat] agent read failed:", err?.message);
      res.status(500).json({ message: "Could not load that conversation." });
    }
  });

  app.post("/api/admin/support/live/:id/claim", isSupportAdmin, async (req: any, res) => {
    try {
      const id = Number.parseInt(String(req.params.id), 10);
      const staffId = req.staff?.staffAccountId ?? req.staff?.id ?? getUserId(req);
      const staffName = req.staff?.fullName ?? req.staff?.name ?? "PulsePay Support";
      const claimed = Number.isInteger(id) ? await store.claimSession(id, String(staffId), staffName) : null;
      if (!claimed) {
        res.status(409).json({
          code: "ALREADY_CLAIMED",
          message: "Someone else has already picked this up.",
        });
        return;
      }
      await store.appendMessage({
        sessionId: claimed.id,
        author: "system",
        text: "A member of our team has joined the chat.",
      });
      await publishStatus(claimed.id);
      await auditLog(req, "SUPPORT_LIVE_CHAT_CLAIM", "support_chat_session", String(claimed.id), {
        sessionId: claimed.id,
      });
      res.json({ session: wireSession(claimed) });
    } catch (err: any) {
      console.error("[LiveChat] claim failed:", err?.message);
      res.status(500).json({ message: "Could not claim that conversation." });
    }
  });

  app.post("/api/admin/support/live/:id/messages", isSupportAdmin, async (req: any, res) => {
    try {
      const id = Number.parseInt(String(req.params.id), 10);
      const session = Number.isInteger(id) ? await store.sessionById(id) : null;
      if (!session) {
        res.status(404).json({ message: "Unknown conversation." });
        return;
      }
      const text = String(req.body?.text ?? "").trim();
      if (!text) {
        res.status(400).json({ message: "Write a message first." });
        return;
      }
      if (session.status === "CLOSED") {
        res.status(409).json({ code: "CHAT_CLOSED", message: "This chat is closed." });
        return;
      }

      const staffId = String(req.staff?.staffAccountId ?? req.staff?.id ?? getUserId(req));
      const staffName = req.staff?.fullName ?? req.staff?.name ?? "PulsePay Support";

      if (session.status === "WAITING_AGENT") {
        const claimed = await store.claimSession(session.id, staffId, staffName);
        if (claimed) {
          await store.appendMessage({
            sessionId: session.id,
            author: "system",
            text: "A member of our team has joined the chat.",
          });
          await publishStatus(session.id);
        }
      }

      const { message, deduped } = await store.appendMessage({
        sessionId: session.id,
        author: "agent",
        text,
        authorStaffId: staffId,
        authorName: staffName,
        clientToken: String(req.body?.clientToken ?? "").trim() || null,
      });

      if (!deduped) {
        await auditLog(req, "SUPPORT_LIVE_CHAT_REPLY", "support_chat_session", String(session.id), {
          sessionId: session.id,
          seq: message.seq,
        });
      }
      res.json({ message, deduped });
    } catch (err: any) {
      console.error("[LiveChat] agent send failed:", err?.message);
      res.status(500).json({ message: "Could not send that message." });
    }
  });

  app.post("/api/admin/support/live/:id/close", isSupportAdmin, async (req: any, res) => {
    try {
      const id = Number.parseInt(String(req.params.id), 10);
      const staffId = String(req.staff?.staffAccountId ?? req.staff?.id ?? getUserId(req));
      const closed = Number.isInteger(id) ? await store.closeSession(id, staffId) : null;
      if (!closed) {
        res.status(409).json({ message: "That conversation is already closed." });
        return;
      }
      await store.appendMessage({
        sessionId: closed.id,
        author: "system",
        text: "This chat has been closed by our team. If you need anything else, start a new chat.",
      });
      await publishStatus(closed.id);
      await auditLog(req, "SUPPORT_LIVE_CHAT_CLOSE", "support_chat_session", String(closed.id), {
        sessionId: closed.id,
      });
      res.json({ session: wireSession(closed) });
    } catch (err: any) {
      console.error("[LiveChat] close failed:", err?.message);
      res.status(500).json({ message: "Could not close that conversation." });
    }
  });

  app.post("/api/admin/support/live/:id/ticket", isSupportAdmin, async (req: any, res) => {
    const id = Number.parseInt(String(req.params.id), 10);
    const session = Number.isInteger(id) ? await store.sessionById(id) : null;
    if (!session) {
      res.status(404).json({ message: "Unknown conversation." });
      return;
    }
    const staffId = String(req.staff?.staffAccountId ?? req.staff?.id ?? getUserId(req));
    const ticket = mintTicket("staff", staffId, session.id);
    if (!ticket) {
      res.status(503).json({ code: "REALTIME_UNAVAILABLE", message: "Live updates are unavailable." });
      return;
    }
    res.json({ ticket, expiresInMs: 30_000 });
  });
}

export function newClientToken(): string {
  return crypto.randomUUID();
}
