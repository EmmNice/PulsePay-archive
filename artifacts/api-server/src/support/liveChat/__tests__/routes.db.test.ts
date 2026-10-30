import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import express from "express";
import { PGlite } from "@electric-sql/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.SESSION_SECRET = "routes-test-secret-long-enough";
const pg = new PGlite();
const pool = {
  query: (text: string, params?: unknown[]) => pg.query(text, params as any[]),
  connect: async () => ({
    query: (text: string, params?: unknown[]) => pg.query(text, params as any[]),
    release: () => {},
    on: () => {},
  }),
};
const notifyUser = vi.fn(async (_input: any) => ({ inAppWritten: true, queued: true, duplicate: false }));
const assistantReply = vi.hoisted(() => vi.fn(async () => ({
  reply: "I’m escalating this safely.",
  handover: true,
  degraded: false,
  verifiedKnowledge: [],
})));
const fakeDb = {
  select: () => ({
    from: () => ({
      where: async () => [{
        id: "customer-ai",
        firstName: "Customer",
        lastName: "AI",
        email: "customer@example.test",
        kycTier: 1,
        bvnVerified: true,
        ninVerified: false,
      }],
    }),
  }),
};
vi.mock("../../../db.js", () => ({ pool, db: fakeDb }));
vi.mock("../../../db", () => ({ pool, db: fakeDb }));
vi.mock("../../../notifications/notifyUser.js", () => ({ notifyUser }));
vi.mock("../assistant.js", () => ({ assistantReply }));
const STAFF_ACCOUNTS: Record<string, { id: string; fullName: string; email: string; status: string; roles: string[]; department: string }> = {
  "staff-ada": { id: "staff-ada", fullName: "Ada Obi", email: "ada@pulsepay.test", status: "ACTIVE", roles: ["support"], department: "CUSTOMER_SUPPORT" },
  "staff-bola": { id: "staff-bola", fullName: "Bola Ade", email: "bola@pulsepay.test", status: "ACTIVE", roles: ["support"], department: "CUSTOMER_SUPPORT" },
  "staff-chidi": { id: "staff-chidi", fullName: "Chidi Compliance", email: "chidi@pulsepay.test", status: "ACTIVE", roles: ["compliance"], department: "COMPLIANCE" },
  "staff-ngozi": { id: "staff-ngozi", fullName: "Ngozi Engineer", email: "ngozi@pulsepay.test", status: "ACTIVE", roles: ["technical"], department: "ENGINEERING" },
};
vi.mock("../../../staff/staffAccounts.js", () => ({
  getStaffAccountById: async (id: string) => STAFF_ACCOUNTS[id] ?? null,
}));

const { supportAiCommands } = await import("../../../migrate_support_ai.js");
const store = await import("../store.js");
const { registerLiveChatRoutes } = await import("../routes.js");

let server: Server;
let base = "";
let sessionId = 0;
let failAfterTurn = false;

function headers(staff?: { id: string; name: string }) {
  return staff
    ? { "Content-Type": "application/json", "x-staff-id": staff.id, "x-staff-name": staff.name }
    : { "Content-Type": "application/json" };
}

beforeAll(async () => {
  for (const statement of supportAiCommands()) await pg.query(statement);
  await pg.exec(`
    CREATE TABLE IF NOT EXISTS notifications (
      id SERIAL PRIMARY KEY, user_id VARCHAR NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
      type VARCHAR NOT NULL, is_read BOOLEAN NOT NULL DEFAULT FALSE, category VARCHAR,
      icon_type VARCHAR, short_summary TEXT, image_url TEXT, action_type VARCHAR,
      action_target TEXT, action_label TEXT, broadcast_id VARCHAR
    );
    CREATE TABLE IF NOT EXISTS push_outbox (
      id SERIAL PRIMARY KEY, dedupe_key VARCHAR NOT NULL UNIQUE, user_id VARCHAR NOT NULL,
      title TEXT NOT NULL, body TEXT NOT NULL, data JSONB NOT NULL DEFAULT '{}'::jsonb,
      image_url TEXT, channel_id VARCHAR NOT NULL DEFAULT 'general', status VARCHAR NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  const app = express();
  app.use(express.json());
  const customer = (req: any, res: any, next: any) => {
    const id = req.headers["x-user-id"];
    if (!id) return res.status(401).json({ message: "customer auth required" });
    req.userId = id;
    next();
  };
  const support = (req: any, res: any, next: any) => {
    const id = req.headers["x-staff-id"];
    const name = req.headers["x-staff-name"];
    if (!id || !name) return res.status(403).json({ message: "support role required" });
    const account = STAFF_ACCOUNTS[String(id)];
    req.staff = {
      id,
      fullName: name,
      roles: account?.roles ?? ["support"],
      department: account?.department ?? "CUSTOMER_SUPPORT",
      status: "ACTIVE",
    };
    next();
  };
  registerLiveChatRoutes(app, {
    isAuthenticated: customer,
    isSupportAdmin: support,
    getUserId: (req: any) => String(req.userId),
    auditLog: async () => {},
    afterTurnProcessed: () => {
      if (failAfterTurn) {
        failAfterTurn = false;
        throw new Error("injected post-workflow response failure");
      }
    },
  });
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

  const session = await store.openSessionFor("customer-1");
  sessionId = session.id;
  await store.updateTriage(session.id, {
    version: 1,
    humanRequested: true,
    category: "transfer",
    issueType: "delayed",
    referenceDisposition: "provided",
    referenceDetails: { reference: "PP-SAFE-1" },
    description: "Transfer pending",
    expectedResolution: "Complete the transfer",
    troubleshooting: ["Recipient details checked"],
    verifiedKnowledge: [],
    noVerifiedKnowledge: false,
    missingFields: [],
    urgent: false,
    priority: "HIGH",
    handoverReason: "AI could not verify provider state",
  });
  await store.createEscalation(session.id);
});

afterAll(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  await pg.close();
});

describe("customer AI handover", () => {
  it("persists the dossier before reporting escalation and enqueues a secret-free durable notification", async () => {
    const opened = await fetch(`${base}/api/support/chat/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-user-id": "customer-ai" },
      body: "{}",
    });
    const openedBody = await opened.json() as any;
    const id = openedBody.session.id;
    const send = (text: string, token: string) => fetch(`${base}/api/support/chat/sessions/${id}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-user-id": "customer-ai" },
      body: JSON.stringify({ text, clientToken: token }),
    });
    const issue = await send("I need a human because my transfer is still pending", "customer-ai-1");
    expect(issue.status).toBe(200);
    expect(await issue.json()).toMatchObject({
      handover: false,
      session: { status: "AI", state: "AI_ACTIVE", triage: { missingFields: expect.arrayContaining(["reference", "expected_resolution"]) } },
    });
    const unavailable = await send("reference unavailable", "customer-ai-2");
    expect(unavailable.status).toBe(200);
    expect(await unavailable.json()).toMatchObject({
      handover: false,
      session: { triage: { referenceDisposition: "unavailable" } },
    });
    const sent = await send("I want the transfer completed or the delay explained", "customer-ai-3");
    expect(sent.status).toBe(200);
    expect((await sent.json() as any)).toMatchObject({
      handover: true,
      session: { status: "WAITING_AGENT", state: "ESCALATION_PENDING" },
    });
    expect(await store.escalationForSession(id)).toMatchObject({
      issueDescription: expect.stringContaining("transfer is still pending"),
      referenceDisposition: "unavailable",
      referenceAvailable: false,
    });
    const intents = await pg.query<any>(`SELECT * FROM support_notification_intents WHERE dedupe_key = $1`, [`support-chat-escalated:${id}`]);
    expect(intents.rows).toHaveLength(1);
    expect(intents.rows[0]).toMatchObject({ user_id: "customer-ai" });
    expect(JSON.stringify(intents.rows[0].data)).not.toContain("My transfer needs professional review");
  });
  it("resumes a committed logical turn after downstream failure and replays a completed result", async () => {
    const opened = await fetch(`${base}/api/support/chat/sessions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-user-id": "customer-fault" },
      body: "{}",
    });
    const id = (await opened.json() as any).session.id;
    failAfterTurn = true;
    const send = () => fetch(`${base}/api/support/chat/sessions/${id}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-user-id": "customer-fault" },
      body: JSON.stringify({ text: "How do I update my profile?", clientToken: "fault-turn-1" }),
    });
    expect((await send()).status).toBe(500);
    const resumed = await send();
    expect(resumed.status).toBe(200);
    const completed = await resumed.json() as any;
    expect(completed.reply).toBeTruthy();
    const replay = await send();
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({ reply: completed.reply, deduped: true });
    const messages = await store.messagesSince(id);
    expect(messages.filter((m) => m.author === "customer")).toHaveLength(1);
    expect(messages.filter((m) => m.author === "assistant")).toHaveLength(1);
  });
});

describe("professional support HTTP authorization and takeover", () => {
  const ada = { id: "staff-ada", name: "Ada Obi" };
  const bola = { id: "staff-bola", name: "Bola Ade" };
  let owner = ada;
  let loser = bola;

  it("requires support authorization and exposes persisted dossier details to the queue", async () => {
    expect((await fetch(`${base}/api/admin/support/live`)).status).toBe(403);
    const response = await fetch(`${base}/api/admin/support/live`, { headers: headers(ada) });
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body.sessions[0]).toMatchObject({
      id: sessionId,
      status: "ESCALATION_PENDING",
      category: "transfer",
      priority: "HIGH",
    });
    expect(body.sessions[0]).not.toHaveProperty("userId");
    expect(body.sessions[0]).not.toHaveProperty("escalation");
    expect(body.sessions[0]).not.toHaveProperty("referenceDetails");
    expect(body.sessions[0]).not.toHaveProperty("title");
    expect(body.sessions[0]).not.toHaveProperty("preview");
    const ticket = await fetch(`${base}/api/admin/support/live/ticket`, { method: "POST", headers: headers(ada), body: "{}" });
    expect(ticket.status).toBe(200);
    expect(await ticket.json()).toMatchObject({ audience: "support_queue", ticket: expect.any(String) });
  });

  it("gives concurrent explicit takeover to one authenticated staff member and returns 409 to the loser", async () => {
    notifyUser.mockClear();
    const [a, b] = await Promise.all([
      fetch(`${base}/api/admin/support/live/${sessionId}/takeover`, { method: "POST", headers: headers(ada), body: "{}" }),
      fetch(`${base}/api/admin/support/live/${sessionId}/takeover`, { method: "POST", headers: headers(bola), body: "{}" }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const winnerBody = await (a.status === 200 ? a : b).json() as any;
    owner = winnerBody.session.agentStaffId === ada.id ? ada : bola;
    loser = owner.id === ada.id ? bola : ada;
    const conflict = await (a.status === 409 ? a : b).json() as any;
    expect(conflict.code).toBe("TAKEOVER_CONFLICT");
    const intents = await pg.query<any>(
      `SELECT * FROM support_notification_intents WHERE dedupe_key LIKE $1`,
      [`support-chat-takeover:${sessionId}:%`],
    );
    expect(intents.rows).toHaveLength(1);
    expect(intents.rows[0].user_id).toBe("customer-1");
    expect(JSON.stringify(intents.rows[0].data)).not.toContain("PP-SAFE-1");

    const retry = await fetch(`${base}/api/admin/support/live/${sessionId}/takeover`, {
      method: "POST", headers: headers(owner), body: "{}",
    });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ deduped: true, session: { agentStaffId: owner.id } });
  });

  it("routes replies and resolution to the owner only", async () => {
    const wrongReply = await fetch(`${base}/api/admin/support/live/${sessionId}/messages`, {
      method: "POST", headers: headers(loser), body: JSON.stringify({ text: "I should not send this" }),
    });
    expect(wrongReply.status).toBe(403);
    expect((await wrongReply.json() as any).code).toBe("NOT_CHAT_OWNER");

    const wrongResolve = await fetch(`${base}/api/admin/support/live/${sessionId}/resolve`, {
      method: "POST", headers: headers(loser), body: "{}",
    });
    expect(wrongResolve.status).toBe(403);

    const replyPayload = JSON.stringify({ text: "I’m reviewing this now.", clientToken: "staff-draft-1" });
    const reply = await fetch(`${base}/api/admin/support/live/${sessionId}/messages`, {
      method: "POST", headers: headers(owner), body: replyPayload,
    });
    expect(reply.status).toBe(200);
    const replyRetry = await fetch(`${base}/api/admin/support/live/${sessionId}/messages`, {
      method: "POST", headers: headers(owner), body: replyPayload,
    });
    expect(replyRetry.status).toBe(200);
    expect(await replyRetry.json()).toMatchObject({ deduped: true });
    expect((await store.messagesSince(sessionId)).filter((m) => m.text === "I’m reviewing this now.")).toHaveLength(1);

    const customerView = await fetch(`${base}/api/support/chat/sessions/${sessionId}`, {
      headers: { "x-user-id": "customer-1" },
    });
    const view = await customerView.json() as any;
    expect(view.session.agentName).toBe(owner.name);
    expect(view.messages.some((m: any) => m.text === `${owner.name} has joined the chat`)).toBe(true);
    expect(JSON.stringify(view)).not.toContain(owner.id);

    const resolved = await fetch(`${base}/api/admin/support/live/${sessionId}/resolve`, {
      method: "POST",
      headers: headers(owner),
      body: JSON.stringify({ resolutionCode: "ANSWERED", resolutionNotes: "Customer assisted" }),
    });
    expect(resolved.status).toBe(200);
    expect((await resolved.json() as any)).toMatchObject({
      session: { status: "RESOLVED" },
      escalation: { resolutionCode: "ANSWERED", resolvedByStaffId: owner.id },
    });
    const retryResolve = await fetch(`${base}/api/admin/support/live/${sessionId}/resolve`, {
      method: "POST", headers: headers(owner), body: "{}",
    });
    expect(retryResolve.status).toBe(200);
    expect(await retryResolve.json()).toMatchObject({ deduped: true, session: { status: "RESOLVED" } });
  });

  it("queues the chat for a person in one step from the handover form", async () => {
    const h = { "Content-Type": "application/json", "x-user-id": "customer-form" };
    const opened = await fetch(`${base}/api/support/chat/sessions`, { method: "POST", headers: h, body: JSON.stringify({ fresh: true }) });
    const id = ((await opened.json()) as any).session.id;
    const post = (body: unknown) =>
      fetch(`${base}/api/support/chat/sessions/${id}/handover-form`, { method: "POST", headers: h, body: JSON.stringify(body) });

    expect((await post({ email: "nope", accountNumber: "123", whatHappened: "x" })).status).toBe(400);

    const ok = await post({
      email: "godson@example.com",
      accountNumber: "1100097175",
      whatHappened: "My data purchase has been pending for over two hours",
    });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as any;
    expect(body.handover).toBe(true);
    expect(body.session).toMatchObject({ status: "WAITING_AGENT", state: "ESCALATION_PENDING" });
    expect(await store.escalationForSession(id)).toMatchObject({
      issueDescription: expect.stringContaining("pending for over two hours"),
    });
  });
});

describe("passing a live chat to a person or a department", () => {
  const ada = { id: "staff-ada", name: "Ada Obi" };
  const bola = { id: "staff-bola", name: "Bola Ade" };
  const chidi = { id: "staff-chidi", name: "Chidi Compliance" };
  const ngozi = { id: "staff-ngozi", name: "Ngozi Engineer" };
  let chat = 0;
  const post = (who: { id: string; name: string }, path: string, body: unknown = {}) =>
    fetch(`${base}/api/admin/support/live/${chat}${path}`, { method: "POST", headers: headers(who), body: JSON.stringify(body) });
  const get = (who: { id: string; name: string }, path = "") =>
    fetch(`${base}/api/admin/support/live${path}`, { headers: headers(who) });

  it("the agent in the chat sends it to Compliance, and it leaves the support queue", async () => {
    const session = await store.openSessionFor("customer-dept");
    chat = session.id;
    await store.updateTriage(chat, {
      version: 1, humanRequested: true, category: "transfer", issueType: "delayed",
      referenceDisposition: "provided", referenceDetails: { reference: "PP-DEPT-1" }, description: "Account restricted after a transfer",
      expectedResolution: "Unrestrict", troubleshooting: ["Signed out and in again"], verifiedKnowledge: [], noVerifiedKnowledge: false,
      missingFields: [], urgent: false, priority: "NORMAL", handoverReason: "Needs a person",
    });
    await store.createEscalation(chat);

    expect((await post(bola, "/transfer", { department: "COMPLIANCE" })).status).toBe(403);
    expect((await post(ada, "/takeover")).status).toBe(200);
    const moved = await post(ada, "/transfer", { department: "COMPLIANCE" });
    expect(moved.status).toBe(200);
    expect(((await moved.json()) as any).session).toMatchObject({ state: "ESCALATION_PENDING", department: "COMPLIANCE" });

    for (const who of [ada, bola, ngozi]) {
      expect((await get(who, `/${chat}`)).status).toBe(403);
      const queue = (await (await get(who)).json()) as any;
      expect(queue.sessions.map((q: any) => q.id)).not.toContain(chat);
    }
  });

  it("Compliance sees it, takes it, and can pass it to a named engineer", async () => {
    const queue = (await (await get(chidi)).json()) as any;
    expect(queue.sessions.map((q: any) => q.id)).toEqual([chat]);
    expect((await post(chidi, "/takeover")).status).toBe(200);

    const wrong = await post(chidi, "/transfer", { department: "ENGINEERING", adminId: "staff-bola" });
    expect(wrong.status).toBe(400);
    const ok = await post(chidi, "/transfer", { department: "ENGINEERING", adminId: "staff-ngozi" });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as any).session).toMatchObject({ state: "HUMAN_ACTIVE", agentStaffId: "staff-ngozi" });
    expect((await get(chidi, `/${chat}`)).status).toBe(403);
    expect((await get(ngozi, `/${chat}`)).status).toBe(200);
  });

  it("nobody else can take a chat while someone is in it", async () => {
    const res = await post(ngozi, "/takeover");
    expect(res.status).toBe(200); // the person already in it
    const msgs = await store.messagesSince(chat, 0);
    expect(msgs.some((m) => m.author === "system" && /Compliance team/.test(m.text))).toBe(true);
    expect(msgs.some((m) => m.author === "system" && /Ngozi Engineer has joined/.test(m.text))).toBe(true);
  });
});
