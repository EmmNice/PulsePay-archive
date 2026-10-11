import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import type { TriageState } from "../triage.js";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const pg = new PGlite();
const poolShim = {
  query: (text: string, params?: unknown[]) => pg.query(text, params as any[]),
  connect: async () => ({
    query: (text: string, params?: unknown[]) => pg.query(text, params as any[]),
    release: () => {},
    on: () => {},
  }),
};
vi.mock("../../../db.js", () => ({ pool: poolShim, db: {} }));
vi.mock("../../../db", () => ({ pool: poolShim, db: {} }));

const { supportAiCommands } = await import("../../../migrate_support_ai.js");
const store = await import("../store.js");

beforeAll(async () => {
  for (const statement of supportAiCommands()) await pg.query(statement);
});

beforeEach(async () => {
  await pg.query(`DELETE FROM support_chat_customer_turns`);
  await pg.query(`DELETE FROM support_chat_messages`);
  await pg.query(`DELETE FROM support_chat_escalations`);
  await pg.query(`DELETE FROM support_notification_intents`);
  await pg.query(`DELETE FROM support_socket_nonces`);
  await pg.query(`DELETE FROM support_chat_sessions`);
  await pg.query(`DELETE FROM support_agent_presence`);
});

async function session(userId = "user-1") {
  return store.openSessionFor(userId);
}

async function escalate(id: number, overrides: Partial<TriageState> = {}) {
  const triage = {
    version: 1 as const,
    humanRequested: true,
    category: "transfer",
    issueType: "delayed",
    referenceDisposition: "provided" as const,
    referenceDetails: { reference: "PP-TEST-1" },
    description: "Transfer pending after troubleshooting",
    expectedResolution: "Complete the transfer or explain the delay",
    troubleshooting: ["Customer checked recipient details"],
    verifiedKnowledge: [],
    noVerifiedKnowledge: false,
    missingFields: [],
    urgent: false,
    priority: "HIGH" as const,
    handoverReason: "Professional review is required",
    ...overrides,
  } satisfies TriageState;
  await store.updateTriage(id, triage);
  return store.createEscalation(id);
}

describe("authoritative support state", () => {
  it("opens and reuses an AI_ACTIVE conversation", async () => {
    const first = await session();
    expect(first.status).toBe("AI_ACTIVE");
    expect((await session()).id).toBe(first.id);
  });

  it("starts a new conversation by resolving an AI or pending one", async () => {
    const first = await session();
    await escalate(first.id);
    const next = await store.startNewSessionFor("user-1");
    expect(next.status).toBe("AI_ACTIVE");
    expect(next.id).not.toBe(first.id);
    expect((await store.sessionById(first.id))?.status).toBe("RESOLVED");
    expect((await store.escalationForSession(first.id))?.resolutionCode).toBe("CUSTOMER_NEW_CHAT");
  });

  it("does not let a customer replace a HUMAN_ACTIVE conversation", async () => {
    const first = await session();
    await escalate(first.id);
    await store.takeOverSession(first.id, "staff-1", "Ada Obi");
    expect((await store.startNewSessionFor("user-1")).id).toBe(first.id);
  });
});

describe("messages", () => {
  it("allocates ordered sequence numbers and deduplicates retries", async () => {
    const s = await session();
    const first = await store.appendMessage({ sessionId: s.id, author: "customer", text: "one", clientToken: "t1" });
    const retry = await store.appendMessage({ sessionId: s.id, author: "customer", text: "one", clientToken: "t1" });
    await store.appendMessage({ sessionId: s.id, author: "assistant", text: "two" });
    expect(retry.deduped).toBe(true);
    expect(retry.message.id).toBe(first.message.id);
    expect((await store.messagesSince(s.id)).map((m) => m.seq)).toEqual([1, 2]);
  });

  it("durably claims and completes one logical customer turn under concurrent retry", async () => {
    const s = await session();
    const a = await store.appendCustomerTurn({ sessionId: s.id, text: "help", clientToken: "logical-1" });
    const b = await store.appendCustomerTurn({ sessionId: s.id, text: "help", clientToken: "logical-1" });
    expect([a.deduped, b.deduped]).toEqual([false, true]);
    const turnId = a.turn.id;
    const [claimA, claimB] = await Promise.all([
      store.claimCustomerTurn(turnId, "worker-a"),
      store.claimCustomerTurn(turnId, "worker-b"),
    ]);
    expect([claimA, claimB].filter(Boolean)).toHaveLength(1);
    const winner = claimA ? "worker-a" : "worker-b";
    await store.completeCustomerTurn(turnId, winner, { reply: "stored reply", handover: false });
    await expect(store.customerTurnById(turnId)).resolves.toMatchObject({
      state: "COMPLETED",
      result: { reply: "stored reply", handover: false },
    });
    expect((await store.messagesSince(s.id)).filter((m) => m.author === "customer")).toHaveLength(1);
  });

  it("adopts a pre-turn-schema token and replays its stored response", async () => {
    const s = await session();
    await store.appendMessage({ sessionId: s.id, author: "customer", text: "legacy question", clientToken: "legacy-token" });
    await store.appendMessage({ sessionId: s.id, author: "assistant", text: "legacy answer" });
    const adopted = await store.appendCustomerTurn({ sessionId: s.id, text: "legacy question", clientToken: "legacy-token" });
    expect(adopted).toMatchObject({
      deduped: true,
      turn: { state: "COMPLETED", result: { reply: "legacy answer", handover: false } },
    });
    expect((await store.messagesSince(s.id))).toHaveLength(2);
  });

  it("releases a failed customer turn so the same token can resume", async () => {
    const s = await session();
    const { turn } = await store.appendCustomerTurn({ sessionId: s.id, text: "resume", clientToken: "logical-2" });
    expect(await store.claimCustomerTurn(turn.id, "failed-worker")).not.toBeNull();
    await store.releaseCustomerTurn(turn.id, "failed-worker", new Error("downstream unavailable"));
    expect(await store.claimCustomerTurn(turn.id, "retry-worker")).not.toBeNull();
  });

  it("renews an active claim so a long provider chain cannot be stolen", async () => {
    const s = await session();
    const { turn } = await store.appendCustomerTurn({ sessionId: s.id, text: "long turn", clientToken: "logical-long" });
    expect(await store.claimCustomerTurn(turn.id, "slow-worker")).not.toBeNull();
    await pg.query(`UPDATE support_chat_customer_turns SET claimed_at=now() - interval '10 minutes' WHERE id=$1`, [turn.id]);
    expect(await store.renewCustomerTurnClaim(turn.id, "slow-worker")).toBe(true);
    expect(await store.claimCustomerTurn(turn.id, "retry-worker")).toBeNull();
    expect(await store.renewCustomerTurnClaim(turn.id, "wrong-worker")).toBe(false);
  });

  it("allows pending collection but refuses AI output after explicit takeover", async () => {
    const s = await session();
    await escalate(s.id);
    await expect(store.appendMessage({ sessionId: s.id, author: "assistant", text: "one final collection question" }))
      .resolves.toMatchObject({ message: { author: "assistant" } });
    await store.takeOverSession(s.id, "staff-1", "Ada Obi");
    await expect(store.appendMessage({ sessionId: s.id, author: "assistant", text: "late AI reply" }))
      .rejects.toMatchObject({ code: "INVALID_CHAT_STATE" });
  });

  it("refuses customer messages after resolution", async () => {
    const s = await session();
    await escalate(s.id);
    await store.takeOverSession(s.id, "staff-1", "Ada Obi");
    await store.resolveSession(s.id, "staff-1", "Ada Obi");
    await expect(store.appendMessage({ sessionId: s.id, author: "customer", text: "late" }))
      .rejects.toMatchObject({ code: "CHAT_RESOLVED" });
  });
});

describe("escalation dossier", () => {
  it("atomically moves AI_ACTIVE to ESCALATION_PENDING and persists all supplied context", async () => {
    const s = await session();
    const result = await escalate(s.id);
    expect(result?.created).toBe(true);
    expect(result?.session.status).toBe("ESCALATION_PENDING");
    expect(result?.escalation).toMatchObject({
      sessionId: s.id,
      category: "transfer",
      referenceAvailable: true,
      referenceDetails: { reference: "PP-TEST-1" },
      priority: "HIGH",
    });
  });

  it("is idempotent and keeps exactly one dossier", async () => {
    const s = await session();
    const first = await escalate(s.id);
    const retry = await escalate(s.id, { description: "different retry payload" });
    expect(first?.created).toBe(true);
    expect(retry?.created).toBe(false);
    expect(retry?.escalation.id).toBe(first?.escalation.id);
    const count = await pg.query<{ n: number }>(`SELECT count(*)::int AS n FROM support_chat_escalations WHERE session_id = $1`, [s.id]);
    expect(count.rows[0].n).toBe(1);
  });
});

describe("explicit takeover and ownership", () => {
  it("has one winner under concurrent takeover", async () => {
    const s = await session();
    await escalate(s.id);
    const outcomes = await Promise.all([
      store.takeOverSession(s.id, "staff-1", "Ada Obi"),
      store.takeOverSession(s.id, "staff-2", "Bola Ade"),
    ]);
    const winners = outcomes.filter(Boolean);
    expect(winners).toHaveLength(1);
    expect(winners[0]?.session.status).toBe("HUMAN_ACTIVE");
    expect(["staff-1", "staff-2"]).toContain(winners[0]?.session.agentStaffId);
    const joined = (await store.messagesSince(s.id)).filter((m) => m.text.endsWith("has joined the chat"));
    expect(joined).toHaveLength(1);
    expect(joined[0].text).toContain(winners[0]?.session.agentName);
  });

  it("returns idempotent success to the same takeover owner and conflict to another", async () => {
    const s = await session();
    await escalate(s.id);
    const first = await store.takeOverSession(s.id, "staff-1", "Ada Obi");
    const retry = await store.takeOverSession(s.id, "staff-1", "Ada Obi");
    const other = await store.takeOverSession(s.id, "staff-2", "Bola Ade");
    expect(first).toMatchObject({ deduped: false, session: { agentStaffId: "staff-1" } });
    expect(retry).toMatchObject({ deduped: true, session: { agentStaffId: "staff-1" } });
    expect(other).toBeNull();
    expect((await store.messagesSince(s.id)).filter((m) => m.text.endsWith("has joined the chat"))).toHaveLength(1);
  });

  it("does not assign merely because staff presence exists", async () => {
    const s = await session();
    await escalate(s.id);
    await store.touchAgentPresence("staff-1", "Ada Obi");
    expect((await store.sessionById(s.id))?.status).toBe("ESCALATION_PENDING");
    expect((await store.sessionById(s.id))?.agentStaffId).toBeNull();
  });

  it("allows only the owner to reply and resolve", async () => {
    const s = await session();
    await escalate(s.id);
    await store.takeOverSession(s.id, "staff-1", "Ada Obi");
    await expect(store.appendMessage({ sessionId: s.id, author: "agent", text: "mine?", authorStaffId: "staff-2", authorName: "Bola" }))
      .rejects.toMatchObject({ code: "NOT_CHAT_OWNER" });
    await expect(store.resolveSession(s.id, "staff-2", "Bola"))
      .rejects.toMatchObject({ code: "NOT_CHAT_OWNER" });

    const reply = await store.appendMessage({ sessionId: s.id, author: "agent", text: "I can help", authorStaffId: "staff-1", authorName: "Ada Obi" });
    expect(reply.message.authorName).toBe("Ada Obi");
    const resolved = await store.resolveSession(s.id, "staff-1", "Ada Obi", { code: "ANSWERED", notes: "Customer confirmed" });
    expect(resolved.status).toBe("RESOLVED");
    await expect(store.resolveSession(s.id, "staff-1", "Ada Obi")).resolves.toMatchObject({ status: "RESOLVED", deduped: true });
    await expect(store.resolveSession(s.id, "staff-2", "Bola")).rejects.toMatchObject({ code: "CHAT_RESOLVED" });
    expect(await store.escalationForSession(s.id)).toMatchObject({
      resolvedByStaffId: "staff-1",
      resolvedByStaffName: "Ada Obi",
      resolutionCode: "ANSWERED",
      resolutionNotes: "Customer confirmed",
    });
  });

  it("supports an explicit owner release and a later new winner", async () => {
    const s = await session();
    await escalate(s.id);
    await store.takeOverSession(s.id, "staff-1", "Ada Obi");
    await expect(store.releaseSession(s.id, "staff-2")).rejects.toMatchObject({ code: "NOT_CHAT_OWNER" });
    expect((await store.releaseSession(s.id, "staff-1")).status).toBe("ESCALATION_PENDING");
    expect((await store.takeOverSession(s.id, "staff-2", "Bola Ade"))?.session.agentStaffId).toBe("staff-2");
  });
});

describe("persisted queue", () => {
  it("returns escalation details and prioritises urgent waiting work", async () => {
    const normal = await session("normal");
    const urgent = await session("urgent");
    await escalate(normal.id, { priority: "NORMAL" });
    await escalate(urgent.id, { priority: "URGENT", category: "security", issueType: "fraud", urgent: true });
    const queue = await store.agentQueue();
    expect(queue.map((item) => item.id)).toEqual([urgent.id, normal.id]);
    expect(queue[0]).toMatchObject({ category: "security", priority: "URGENT" });
    expect(queue[0]).not.toHaveProperty("userId");
    expect(queue[0]).not.toHaveProperty("escalation");
    expect(queue[0]).not.toHaveProperty("referenceDetails");
    expect(queue[0]).not.toHaveProperty("issueDescription");
    expect(queue[0]).not.toHaveProperty("title");
    expect(queue[0]).not.toHaveProperty("preview");
    const raw = await pg.query<{ id: number; created_at: string }>(
      `SELECT id, created_at FROM support_chat_escalations WHERE session_id = $1`,
      [urgent.id],
    );
    expect(new Date(queue[0].escalatedAt).getTime()).toBe(new Date(raw.rows[0].created_at).getTime());
  });

  it("removes resolved work", async () => {
    const s = await session();
    await escalate(s.id);
    await store.takeOverSession(s.id, "staff-1", "Ada Obi");
    await store.resolveSession(s.id, "staff-1", "Ada Obi");
    expect(await store.agentQueue()).toEqual([]);
  });
});
