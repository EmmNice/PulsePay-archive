import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";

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
const assistantReply = vi.hoisted(() => vi.fn());
vi.mock("../../../db.js", () => ({ pool: poolShim, db: {} }));
vi.mock("../../../db", () => ({ pool: poolShim, db: {} }));
vi.mock("../assistant.js", () => ({ assistantReply }));

const { supportAiCommands } = await import("../../../migrate_support_ai.js");
const store = await import("../store.js");
const { processSupportTurn } = await import("../workflow.js");

beforeAll(async () => {
  for (const statement of supportAiCommands()) await pg.query(statement);
});

beforeEach(async () => {
  assistantReply.mockReset();
  assistantReply.mockResolvedValue({
    reply: "A model response",
    handover: false,
    degraded: false,
    verifiedKnowledge: [],
  });
  await pg.query("DELETE FROM support_chat_messages");
  await pg.query("DELETE FROM support_chat_escalations");
  await pg.query("DELETE FROM support_chat_sessions");
});

async function open(userId: string) {
  return store.openSessionFor(userId);
}

async function turn(sessionId: number, message: string) {
  return processSupportTurn({ sessionId, user: { firstName: "Test" }, message, history: [] });
}

describe("shared support triage workflow", () => {
  it("puts verified KB guidance before model prose", async () => {
    assistantReply.mockResolvedValueOnce({
      reply: "Different model wording",
      handover: false,
      degraded: false,
      verifiedKnowledge: [{
        id: 3,
        question: "Why is my card declined?",
        answer: "Freeze and unfreeze the card once, then retry.",
        category: "card",
      }],
    });
    const session = await open("kb-user");
    const result = await turn(session.id, "My card is declined");
    expect(result.reply).toBe("Freeze and unfreeze the card once, then retry.");
    expect(result.triage.verifiedKnowledge).toHaveLength(1);
  });

  it("recognises a bare human request but never transfers on that turn", async () => {
    const session = await open("human-user");
    const result = await turn(session.id, "human please");
    expect(assistantReply).not.toHaveBeenCalled();
    expect(result).toMatchObject({ escalationCreated: false, session: { status: "AI_ACTIVE" } });
    expect(result.triage.humanRequested).toBe(true);
    expect(result.reply).toContain("connect you with someone from our support team");
    expect(result.reply).toContain("What do you need help with?");
  });

  it("suppresses a model sentinel until the persisted minimum record is ready", async () => {
    assistantReply.mockResolvedValue({
      reply: "Transfer now.\n[HANDOVER]",
      handover: true,
      degraded: false,
      verifiedKnowledge: [],
    });
    const session = await open("sentinel-user");
    const first = await turn(session.id, "My transfer is pending and I need help");
    expect(first.escalationCreated).toBe(false);
    expect(first.reply).not.toContain("HANDOVER");
    expect(first.reply).not.toMatch(/knowledge.base/i);
    expect(first.reply).toContain("Let me get the details");
    expect(first.reply).toContain("transaction reference");

    await turn(session.id, "reference unavailable");
    const done = await turn(session.id, "I want the transfer completed or the delay explained");
    expect(done).toMatchObject({ escalationCreated: true, session: { status: "ESCALATION_PENDING" } });
    expect(await store.escalationForSession(session.id)).toMatchObject({
      category: "transfer",
      referenceDisposition: "unavailable",
      referenceAvailable: false,
      missingInformation: null,
    });
  });

  it("persists collection state and reloads transcript values across turns", async () => {
    const session = await open("reload-user");
    await turn(session.id, "My wallet balance is wrong after funding");
    const reloaded = await store.sessionById(session.id);
    expect(reloaded?.triageState).toMatchObject({
      category: "wallet",
      description: expect.stringContaining("wallet balance is wrong"),
    });
    await turn(session.id, "I cannot find the transaction reference");
    expect((await store.sessionById(session.id))?.triageState.referenceDisposition).toBe("unavailable");
  });

  it("escalates fraud immediately at URGENT priority with missing fields", async () => {
    const session = await open("urgent-user");
    const result = await turn(session.id, "My account was hacked and this payment is not mine");
    expect(assistantReply).not.toHaveBeenCalled();
    expect(result).toMatchObject({ escalationCreated: true, session: { status: "ESCALATION_PENDING" } });
    expect(await store.escalationForSession(session.id)).toMatchObject({
      category: "security",
      priority: "URGENT",
      referenceDisposition: "unknown",
      missingInformation: expect.stringContaining("reference"),
    });
  });

  it("discards an in-flight model result when staff take over", async () => {
    let releaseModel!: (value: any) => void;
    assistantReply.mockImplementationOnce(() => new Promise((resolve) => { releaseModel = resolve; }));
    const session = await open("in-flight-user");
    const pendingTurn = turn(session.id, "My card is declined");
    await vi.waitFor(() => expect(assistantReply).toHaveBeenCalledTimes(1));

    await turn(session.id, "My account was hacked");
    await store.takeOverSession(session.id, "staff-1", "Ada Obi");
    releaseModel({
      reply: "Late model result",
      handover: true,
      degraded: false,
      verifiedKnowledge: [{ id: 99, question: "Late", answer: "Late", category: "card" }],
    });

    const result = await pendingTurn;
    expect(result).toMatchObject({ reply: null, session: { status: "HUMAN_ACTIVE" } });
    expect((await store.sessionById(session.id))?.triageState.verifiedKnowledge).toEqual([]);
  });

  it("persists only one final acknowledgement for concurrent ready turns", async () => {
    const session = await open("concurrent-user");
    await store.updateTriage(session.id, {
      version: 1,
      humanRequested: true,
      category: "transfer",
      issueType: "delayed",
      referenceDisposition: "unavailable",
      referenceDetails: null,
      description: "Transfer is pending",
      expectedResolution: "Complete the transfer",
      troubleshooting: ["Already retried"],
      verifiedKnowledge: [],
      noVerifiedKnowledge: false,
      missingFields: [],
      urgent: false,
      priority: "NORMAL",
      handoverReason: null,
    });
    assistantReply.mockResolvedValue({ reply: "Recommend review", handover: true, degraded: false, verifiedKnowledge: [] });

    const results = await Promise.all([
      turn(session.id, "The transfer is still pending"),
      turn(session.id, "It still has not arrived"),
    ]);
    expect(results.filter((result) => result.escalationCreated)).toHaveLength(1);
    const finalReplies = (await store.messagesSince(session.id)).filter((message) =>
      message.author === "assistant" && message.text.includes("professional support queue"));
    expect(finalReplies).toHaveLength(1);
  });

  it("does not invoke or persist AI after explicit human takeover", async () => {
    const session = await open("takeover-user");
    await turn(session.id, "My account was hacked");
    await store.takeOverSession(session.id, "staff-1", "Ada Obi");
    assistantReply.mockClear();

    const result = await turn(session.id, "Are you there?");
    expect(result).toMatchObject({ reply: null, session: { status: "HUMAN_ACTIVE" } });
    expect(assistantReply).not.toHaveBeenCalled();
    expect((await store.messagesSince(session.id)).filter((message) => message.author === "assistant")).toHaveLength(1);
  });

  it("redacts secrets before both model use and durable transcript persistence", async () => {
    const session = await open("redaction-user");
    const raw = "My card is blocked. PIN is 1234, OTP is 654321, and card is 4111111111111111";
    const result = await turn(session.id, raw);
    expect(assistantReply).toHaveBeenCalledOnce();
    const modelMessage = assistantReply.mock.calls[0][0].message;
    expect(modelMessage).not.toMatch(/1234|654321|4111111111111111/);
    expect(modelMessage).toContain("[redacted]");

    const { message } = await store.appendMessage({
      sessionId: session.id,
      author: "customer",
      text: raw,
    });
    expect(message.text).not.toMatch(/1234|654321|4111111111111111/);
    expect(message.text).toContain("[redacted]");
    expect(JSON.stringify(result.triage)).not.toMatch(/1234|654321|4111111111111111/);
  });
});
