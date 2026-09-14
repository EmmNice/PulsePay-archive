/**
 * The live support conversation, over HTTP.
 *
 * The WebSocket delivers; everything that CHANGES a conversation happens here, so every write is
 * authenticated per request, rate-limited, idempotent and auditable. See `wsServer.ts` for why that
 * split is deliberate rather than incidental.
 *
 * ## No case is created by any of this
 *
 * Asking for a person moves the session to WAITING_AGENT and puts it in the agent queue. It does not
 * raise a `PP-` case, and it does not send an email. Cases remain the formal record produced by the
 * raise-a-case flow, and only by it. Previously a chat handover created a case AND emailed the
 * customer "just reply to this email to add to your case", which is how a live conversation turned
 * into a mail thread.
 */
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

/** How much of the thread the model is given. Matches the assistant's own window. */
const MODEL_TURNS = 12;

/** A message longer than this is not a chat message. Mirrors the old chat route's ceiling. */
const MAX_MESSAGE_CHARS = 5000;

function turnsFor(messages: store.ChatMessage[]): AssistantTurn[] {
  return messages
    /*
     * Only what the customer and the assistant said. A system line ("you are being connected to a
     * person") and an AGENT's words are not the assistant's memory of its own conversation — replaying
     * an agent's message as if the assistant had said it would have it claim things a human promised.
     */
    .filter((m) => m.author === "customer" || m.author === "assistant")
    .slice(-MODEL_TURNS)
    .map((m) => ({ role: m.author === "customer" ? ("user" as const) : ("assistant" as const), text: m.text }));
}

/** The shape both clients read. */
function wireSession(session: store.ChatSession) {
  return {
    id: session.id,
    status: session.status,
    title: session.title,
    preview: session.preview,
    /* Never the individual agent's name. */
    agentName: session.agentName ? "PulsePay Support" : null,
    waitingSince: session.waitingSince,
    closedAt: session.closedAt,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
  };
}

export function registerLiveChatRoutes(app: Express, deps: Deps): void {
  const { isAuthenticated, isSupportAdmin, getUserId, auditLog } = deps;

  /** The session a customer owns, or null — the ownership check every customer route shares. */
  async function ownedSession(req: any, res: any): Promise<store.ChatSession | null> {
    const id = Number.parseInt(String(req.params.id), 10);
    if (!Number.isInteger(id)) {
      res.status(400).json({ message: "Unknown conversation." });
      return null;
    }
    const session = await store.sessionById(id);
    // Same answer for "does not exist" and "is not yours", so this cannot enumerate other people's.
    if (!session || session.userId !== getUserId(req)) {
      res.status(404).json({ message: "Unknown conversation." });
      return null;
    }
    return session;
  }

  // ══ CUSTOMER ══════════════════════════════════════════════════════════════

  /** The saved chat list, like Fin's. */
  app.get("/api/support/chat/sessions", isAuthenticated, async (req: any, res) => {
    try {
      const sessions = await store.sessionsFor(getUserId(req));
      res.json({ sessions: sessions.map(wireSession) });
    } catch (err: any) {
      console.error("[LiveChat] list failed:", err?.message);
      res.status(500).json({ message: "Could not load your chats." });
    }
  });

  /**
   * Open the current conversation, or start one.
   *
   * Returns the existing open session rather than creating a second — two live threads for one
   * customer would put the same person in the agent queue twice. A CLOSED session is never returned,
   * so this is also "start a new chat" after support has finished with the last one.
   */
  app.post("/api/support/chat/sessions", isAuthenticated, async (req: any, res) => {
    try {
      const session = await store.openSessionFor(getUserId(req));
      res.json({ session: wireSession(session) });
    } catch (err: any) {
      console.error("[LiveChat] open failed:", err?.message);
      res.status(500).json({ message: "Could not open a chat." });
    }
  });

  /** One conversation and its messages. `sinceSeq` makes this the catch-up read as well. */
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

  /**
   * The customer says something.
   *
   * Who answers depends on the session's state, and that is the whole point of the redesign: while
   * the assistant has it, the assistant replies; once a person has taken over, the message goes to
   * the person and the assistant stays out of it. Nothing here decides to escalate on its own except
   * the model's own [HANDOVER].
   */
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
        /*
         * Terminal, by requirement. The client is told the code so it can offer "start a new chat"
         * rather than showing a failure the customer cannot act on.
         */
        res.status(409).json({
          code: "CHAT_CLOSED",
          message: "This chat has been closed. Start a new one and we'll pick it up there.",
        });
        return;
      }

      try {
        /*
         * `clientToken` is what makes a retry safe. A send that times out on a bad connection gets
         * retried by the client; without the token that posts twice, and a duplicate on a support
         * thread reads as the customer repeating themselves.
         */
        const clientToken = String(req.body?.clientToken ?? "").trim() || null;
        const { message, deduped } = await store.appendMessage({
          sessionId: session.id,
          author: "customer",
          text,
          clientToken,
        });

        // A retry of a message already recorded must not produce a second assistant reply.
        if (deduped) {
          res.json({ message, session: wireSession(session), deduped: true });
          return;
        }

        // A person has it: deliver and stop. No AI reply on top of a human conversation.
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
          // The customer's new message is already in `history`; the model is given it as `message`.
          history: history.slice(0, -1),
        });

        /*
         * A degraded reply is delivered to the customer but NOT stored. Keeping it would teach the
         * next turn that the assistant had said something it never said.
         */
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
          /*
           * Hand it to whoever is free, immediately.
           *
           * The assistant has just told the customer that somebody will join shortly, so the wait
           * between that promise and an agent actually having the conversation is the wait that
           * matters. Requiring a person to notice the queue and press Claim made every handover feel
           * manual — and when nobody happened to be looking, the customer sat waiting on a promise.
           *
           * Null when nobody is present, which leaves it in the queue where it is visible. That is
           * the right outcome, not a failure.
           */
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

  /**
   * "I want to speak to a person."
   *
   * Idempotent, and creates no case. The customer stays exactly where they are; what changes is that
   * the conversation appears in the agent queue.
   */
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
      // Only announce the first time, so pressing twice does not post the line twice.
      if (session.status === "AI" && updated?.status === "WAITING_AGENT") {
        await store.appendMessage({
          sessionId: session.id,
          author: "system",
          text: "You're being connected to a member of our team. They'll join this chat shortly.",
        });
        /*
         * Assigned here too, on identical terms to the assistant's own handover.
         *
         * Two entry points to the same state must not behave differently — a customer who taps
         * "Talk to a person" and one the assistant escalates are in the same position, and it would
         * be indefensible for only one of them to be picked up automatically.
         */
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

  /** A ticket to open the socket. See `ticket.ts` for why the socket cannot use the normal credentials. */
  app.post("/api/support/chat/sessions/:id/ticket", isAuthenticated, async (req: any, res) => {
    const session = await ownedSession(req, res);
    if (!session) return;
    const ticket = mintTicket("customer", session.userId, session.id);
    if (!ticket) {
      // No adequately strong SESSION_SECRET. The chat still works over HTTP; it just is not live.
      res.status(503).json({ code: "REALTIME_UNAVAILABLE", message: "Live updates are unavailable." });
      return;
    }
    res.json({ ticket, expiresInMs: 30_000 });
  });

  // ══ AGENT ═════════════════════════════════════════════════════════════════

  /** The queue: who is waiting, longest first. */
  app.get("/api/admin/support/live", isSupportAdmin, async (req: any, res) => {
    try {
      /*
       * This poll is also the presence heartbeat, and the point at which an abandoned conversation
       * goes back in the queue.
       *
       * Both live here rather than in a cron because this endpoint is called precisely when somebody
       * is looking at the queue — so the release happens exactly when there is an audience for the
       * result, and a console nobody has open does nothing at all. A cron would run all night to
       * reshuffle conversations no agent is watching.
       */
      const staffId = String(req.staff?.staffAccountId ?? req.staff?.id ?? getUserId(req));
      const staffName = req.staff?.fullName ?? req.staff?.name ?? "PulsePay Support";
      await store.touchAgentPresence(staffId, staffName);

      /*
       * Released BEFORE the queue is read, so this response already reflects it. Announced per
       * session so a customer whose chat was parked on an absent agent sees it return to waiting
       * rather than sitting on a stale "a member of our team has joined".
       */
      try {
        for (const released of await store.releaseAbandoned()) {
          await publishStatus(released);
        }
      } catch (releaseErr: any) {
        // Never let housekeeping fail the queue an agent is trying to read.
        console.error("[LiveChat] releasing abandoned chats failed:", releaseErr?.message);
      }

      const [sessions, counts] = await Promise.all([store.agentQueue(), store.queueCounts()]);
      res.json({
        sessions: sessions.map((s) => ({
          ...wireSession(s),
          // The agent console DOES show who has it, unlike the customer's view.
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

  /** One conversation, for the agent, with the customer's identity attached. */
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

  /**
   * Take a waiting conversation.
   *
   * Conditional in the UPDATE, so two agents pressing claim in the same second cannot both get it —
   * the second is told, rather than silently joining a conversation somebody else is handling.
   */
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

  /** The agent says something. Goes into the same thread the customer is looking at. */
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

      /*
       * Replying claims it. An agent who starts typing into a waiting conversation has taken it, and
       * making them press Claim first only produces conversations being answered by two people.
       */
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
        // Stored for the audit trail; the customer is shown "PulsePay Support".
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

  /**
   * Finish the conversation. Terminal — there is no reopen.
   *
   * The customer is told in the thread, so a chat that goes read-only underneath them is explained
   * rather than just stopping.
   */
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

  /** A ticket for an agent's socket. */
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

/** A token a client can use to make a send idempotent, exported so both clients agree on the shape. */
export function newClientToken(): string {
  return crypto.randomUUID();
}
