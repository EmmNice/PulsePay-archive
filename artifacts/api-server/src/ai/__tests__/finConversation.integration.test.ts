/**
 * The ownership boundary, executed against a real Postgres engine.
 *
 * ## Why this exists alongside the source-level test
 *
 * `finConversationAccess.test.ts` asserts that `user_id` appears in the WHERE clause of
 * every statement. That catches the refactor that drops it, but it is still a test about
 * the TEXT of a query. It cannot tell you whether the query, run, actually returns
 * nothing for the wrong owner — a mistyped column, a parameter bound in the wrong
 * position, or an `OR` where an `AND` was meant would all satisfy the string assertion
 * and still hand one customer another customer's questions about their own money.
 *
 * A live HTTP probe against the deployment is not a substitute either. It needs a second
 * fully-verified account, which in production means a real inbox; the first attempt
 * returned 401 from a login that had silently failed on email verification, and a 401 is
 * neither the leak it looked like nor the proof it was taken for. Executing the queries
 * here removes the account lifecycle from the question entirely.
 *
 * ## Why PGlite rather than a container
 *
 * These are assertions about SQL — a partial unique index, `INSERT ... SELECT ... WHERE
 * EXISTS`, `ON CONFLICT DO NOTHING`, correlated subqueries. A hand-rolled fake would be
 * asserting against my own reimplementation of the parts most likely to be wrong. PGlite
 * is Postgres compiled to WASM: the same planner, the same constraint enforcement, in
 * process. So this runs in the ordinary suite on every commit, with no database to
 * provision and nothing to skip.
 *
 * The pool in `db.ts` is replaced rather than reconfigured, so no connection is opened to
 * anything real and `DATABASE_URL` is not consulted.
 */
import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";

const client = new PGlite();
const testDb = drizzle(client);

/*
 * The factory is lazy: it runs when `../finConversation.js` is first imported, which
 * happens in `beforeAll` below. A static import would pull it in during module
 * evaluation, before `testDb` above exists.
 */
vi.mock("../../db.js", () => ({
  db: testDb,
  pool: { end: async () => {} },
}));

/** Two customers. Neither may reach the other's thread. */
const ALICE = "user-alice-0000-0000-0000-000000000001";
const BOB = "user-bob-0000-0000-0000-000000000002";

let fin: typeof import("../finConversation.js");

beforeAll(async () => {
  fin = await import("../finConversation.js");
  await fin.ensureFinSchema();
}, 30_000);

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  // Messages follow the conversation out via ON DELETE CASCADE.
  await testDb.execute(sql`DELETE FROM fin_conversations`);
});

/** Alice with one titled, two-turn thread. */
async function seedAlice(): Promise<number> {
  const id = await fin.getOrCreateActiveConversation(ALICE);
  await fin.appendTurn(ALICE, id, { role: "user", text: "How much did I spend on electricity?" });
  await fin.appendTurn(ALICE, id, { role: "assistant", text: "₦4,200 across two payments." });
  await fin.titleIfUnset(ALICE, id, "How much did I spend on electricity?");
  return id;
}

describe("a customer's own conversation", () => {
  it("creates the schema idempotently", async () => {
    /*
     * `ensureFinSchema` memoises, but the CREATE statements have to be safe to run
     * twice regardless: deploys do not run migrations, so a container that restarts
     * runs them again on the same database.
     */
    await expect(fin.ensureFinSchema()).resolves.toBeUndefined();
  });

  it("comes back with its turns in order", async () => {
    const id = await seedAlice();
    const loaded = await fin.loadConversationById(ALICE, id);
    expect(loaded?.id).toBe(id);
    expect(loaded?.turns.map((t) => t.role)).toEqual(["user", "assistant"]);
    expect(loaded?.turns[0].text).toContain("electricity");
    expect(loaded?.title).toContain("electricity");
  });

  it("carries a valid ISO timestamp on every turn", async () => {
    const id = await seedAlice();
    const turns = (await fin.loadConversationById(ALICE, id))?.turns ?? [];
    expect(turns.length).toBe(2);
    for (const t of turns) {
      expect(Number.isNaN(Date.parse(t.createdAt))).toBe(false);
    }
  });

  it("preserves message order under a long thread", async () => {
    const id = await fin.getOrCreateActiveConversation(ALICE);
    for (let i = 0; i < 12; i += 1) {
      await fin.appendTurn(ALICE, id, {
        role: i % 2 === 0 ? "user" : "assistant",
        text: `turn ${i}`,
      });
    }
    const loaded = await fin.loadConversationById(ALICE, id);
    expect(loaded?.turns.map((t) => t.text)).toEqual(
      Array.from({ length: 12 }, (_, i) => `turn ${i}`),
    );
  });

  it("carries the degraded flag through storage", async () => {
    const id = await fin.getOrCreateActiveConversation(ALICE);
    await fin.appendTurn(ALICE, id, { role: "assistant", text: "offline reply", degraded: true });
    await fin.appendTurn(ALICE, id, { role: "assistant", text: "normal reply" });
    const turns = (await fin.loadConversationById(ALICE, id))?.turns ?? [];
    expect(turns[0].degraded).toBe(true);
    expect(turns[1].degraded).toBeUndefined();
  });

  it("stores an apostrophe and a naira sign without mangling them", async () => {
    // Parameterised, not interpolated — but that is a property of the code, and this
    // is the assertion that the property holds when the statement actually runs.
    const id = await fin.getOrCreateActiveConversation(ALICE);
    const awkward = "It's ₦1,000 — why wasn't it 'refunded'? \\ \" ; --";
    await fin.appendTurn(ALICE, id, { role: "user", text: awkward });
    expect((await fin.loadConversationById(ALICE, id))?.turns[0].text).toBe(awkward);
  });

  it("does not treat a quote in a title as SQL", async () => {
    const id = await fin.getOrCreateActiveConversation(ALICE);
    await fin.titleIfUnset(ALICE, id, "'); DROP TABLE fin_messages; --");
    await fin.appendTurn(ALICE, id, { role: "user", text: "still fine" });
    expect((await fin.loadConversationById(ALICE, id))?.turns.length).toBe(1);
  });
});

describe("another customer's conversation is unreachable", () => {
  it("cannot be loaded by id", async () => {
    const id = await seedAlice();
    expect(await fin.loadConversationById(BOB, id)).toBeNull();
  });

  it("does not appear in their history list", async () => {
    await seedAlice();
    expect(await fin.listConversations(BOB)).toEqual([]);
    expect((await fin.listConversations(ALICE)).length).toBe(1);
  });

  it("cannot be reopened", async () => {
    const id = await seedAlice();
    expect(await fin.reopenConversation(BOB, id)).toBe(false);
    // And the refusal is not merely a false return: Alice's thread is still hers.
    expect((await fin.loadActiveConversation(ALICE))?.id).toBe(id);
  });

  it("cannot be appended to", async () => {
    const id = await seedAlice();
    await fin.appendTurn(BOB, id, { role: "user", text: "injected" });
    const loaded = await fin.loadConversationById(ALICE, id);
    /*
     * The INSERT is guarded by an EXISTS on ownership, so a wrong owner writes no row
     * rather than raising — which means the only way to know it was refused is to look
     * at what is stored.
     */
    expect(loaded?.turns.length).toBe(2);
    expect(loaded?.turns.some((t) => t.text === "injected")).toBe(false);
  });

  it("cannot be renamed", async () => {
    const id = await seedAlice();
    await fin.titleIfUnset(BOB, id, "renamed by someone else");
    expect((await fin.loadConversationById(ALICE, id))?.title).not.toContain("renamed");
  });

  it("cannot be closed", async () => {
    const id = await seedAlice();
    await fin.startNewConversation(BOB);
    expect((await fin.loadActiveConversation(ALICE))?.id).toBe(id);
  });

  it("keeps two customers' active threads separate", async () => {
    const aliceId = await seedAlice();
    const bobId = await fin.getOrCreateActiveConversation(BOB);
    expect(bobId).not.toBe(aliceId);
    await fin.appendTurn(BOB, bobId, { role: "user", text: "what is my balance" });

    const aliceActive = await fin.loadActiveConversation(ALICE);
    expect(aliceActive?.id).toBe(aliceId);
    expect(aliceActive?.turns.some((t) => t.text.includes("balance"))).toBe(false);
    expect((await fin.loadActiveConversation(BOB))?.id).toBe(bobId);
  });

  it("is invisible to a customer who has never used Fin", async () => {
    await seedAlice();
    const stranger = "user-stranger-0000-0000-0000-00000000000f";
    expect(await fin.loadActiveConversation(stranger)).toBeNull();
    expect(await fin.listConversations(stranger)).toEqual([]);
  });
});

describe("conversation lifecycle", () => {
  it("permits only one open conversation per customer", async () => {
    await fin.getOrCreateActiveConversation(ALICE);
    /*
     * The partial unique index is the real guard — two tabs opening Fin at the same
     * moment would otherwise fork the thread. Asserted by trying to break it, since
     * the application path is written not to.
     */
    await expect(
      testDb.execute(sql`INSERT INTO fin_conversations (user_id) VALUES (${ALICE})`),
    ).rejects.toThrow();
  });

  it("returns the same conversation on a repeated open", async () => {
    const first = await fin.getOrCreateActiveConversation(ALICE);
    expect(await fin.getOrCreateActiveConversation(ALICE)).toBe(first);
  });

  it("survives two simultaneous opens", async () => {
    // Two tabs. The ON CONFLICT path exists for exactly this.
    const [a, b] = await Promise.all([
      fin.getOrCreateActiveConversation(ALICE),
      fin.getOrCreateActiveConversation(ALICE),
    ]);
    expect(a).toBe(b);
  });

  it("keeps the previous thread when a new one starts", async () => {
    const first = await fin.getOrCreateActiveConversation(ALICE);
    await fin.appendTurn(ALICE, first, { role: "user", text: "electricity spend" });
    await fin.startNewConversation(ALICE);

    const second = await fin.getOrCreateActiveConversation(ALICE);
    expect(second).not.toBe(first);

    // Closed, not deleted: a customer who escalates tomorrow may need today's words.
    expect((await fin.loadConversationById(ALICE, first))?.turns.length).toBe(1);
  });

  it("hides an opened-and-abandoned conversation from history", async () => {
    await fin.getOrCreateActiveConversation(ALICE);
    expect(await fin.listConversations(ALICE)).toEqual([]);
  });

  it("reopens an earlier thread and closes the current one", async () => {
    const first = await fin.getOrCreateActiveConversation(ALICE);
    await fin.appendTurn(ALICE, first, { role: "user", text: "first thread" });
    await fin.startNewConversation(ALICE);
    const second = await fin.getOrCreateActiveConversation(ALICE);
    await fin.appendTurn(ALICE, second, { role: "user", text: "second thread" });

    expect(await fin.reopenConversation(ALICE, first)).toBe(true);
    expect((await fin.loadActiveConversation(ALICE))?.id).toBe(first);

    // The one that was open is closed, not lost.
    expect((await fin.loadConversationById(ALICE, second))?.turns.length).toBe(1);

    const list = await fin.listConversations(ALICE);
    expect(list.length).toBe(2);
    expect(list.filter((c) => c.active).map((c) => c.id)).toEqual([first]);
  });

  it("reopening the already-active thread is a no-op, not a close", async () => {
    const id = await fin.getOrCreateActiveConversation(ALICE);
    await fin.appendTurn(ALICE, id, { role: "user", text: "still here" });
    expect(await fin.reopenConversation(ALICE, id)).toBe(true);
    expect((await fin.loadActiveConversation(ALICE))?.id).toBe(id);
  });

  it("reports not-found for an id that does not exist at all", async () => {
    expect(await fin.loadConversationById(ALICE, 999_999)).toBeNull();
    expect(await fin.reopenConversation(ALICE, 999_999)).toBe(false);
  });

  it("orders history newest-first with a preview of the last message", async () => {
    const first = await fin.getOrCreateActiveConversation(ALICE);
    await fin.appendTurn(ALICE, first, { role: "user", text: "older thread" });
    await fin.startNewConversation(ALICE);
    const second = await fin.getOrCreateActiveConversation(ALICE);
    await fin.appendTurn(ALICE, second, { role: "user", text: "newer thread" });
    await fin.appendTurn(ALICE, second, { role: "assistant", text: "Your balance is ₦500.00." });

    const list = await fin.listConversations(ALICE);
    expect(list.map((c) => c.id)).toEqual([second, first]);
    expect(list[0].preview).toContain("₦500.00");
    expect(list[0].messageCount).toBe(2);
  });

  it("collapses newlines in the preview so a row stays one line", async () => {
    const id = await fin.getOrCreateActiveConversation(ALICE);
    await fin.appendTurn(ALICE, id, { role: "assistant", text: "Line one\n\nLine two\nLine three" });
    const [row] = await fin.listConversations(ALICE);
    expect(row.preview).not.toContain("\n");
    expect(row.preview).toContain("Line one Line two");
  });

  it("leaves the title unset for a greeting, then takes the next message", async () => {
    /*
     * Now that Fin answers "Hi" with a greeting rather than a balance, opening a thread
     * that way is normal — and a history list of conversations all called "Hello"
     * distinguishes nothing. No retry mechanism is needed: `titleIfUnset` runs on every
     * turn and only writes while the title is NULL.
     */
    const id = await fin.getOrCreateActiveConversation(ALICE);
    await fin.appendTurn(ALICE, id, { role: "user", text: "Hello" });
    await fin.titleIfUnset(ALICE, id, "Hello");
    expect((await fin.loadConversationById(ALICE, id))?.title).toBeNull();

    await fin.appendTurn(ALICE, id, { role: "user", text: "How much did I spend on airtime?" });
    await fin.titleIfUnset(ALICE, id, "How much did I spend on airtime?");
    expect((await fin.loadConversationById(ALICE, id))?.title).toBe(
      "How much did I spend on airtime?",
    );
  });

  it("shows a greeting-only thread in history without a title", async () => {
    // It still has to be openable and previewable — a missing title is not a missing row.
    const id = await fin.getOrCreateActiveConversation(ALICE);
    await fin.appendTurn(ALICE, id, { role: "user", text: "Hi" });
    await fin.appendTurn(ALICE, id, { role: "assistant", text: "Hi. What can I look up for you?" });
    await fin.titleIfUnset(ALICE, id, "Hi");

    const [row] = await fin.listConversations(ALICE);
    expect(row.id).toBe(id);
    expect(row.title).toBeNull();
    expect(row.preview).toContain("What can I look up");
  });

  it("titles a thread once and does not rewrite it", async () => {
    const id = await fin.getOrCreateActiveConversation(ALICE);
    await fin.titleIfUnset(ALICE, id, "Monthly spending review");
    await fin.titleIfUnset(ALICE, id, "Something else entirely");
    expect((await fin.loadConversationById(ALICE, id))?.title).toBe("Monthly spending review");
  });

  it("truncates a long first message into a usable title", async () => {
    const id = await fin.getOrCreateActiveConversation(ALICE);
    await fin.titleIfUnset(ALICE, id, "a".repeat(200));
    const title = (await fin.loadConversationById(ALICE, id))?.title ?? "";
    expect(title.length).toBeLessThanOrEqual(61);
    expect(title.endsWith("…")).toBe(true);
  });

  it("carries no support-ticket link, in the schema or the shape", async () => {
    /*
     * Escalation was removed on the product owner's instruction — Fin answers
     * questions rather than filing cases. `ensureFinSchema` drops the column where a
     * previous deploy created it, and nothing in the returned shape mentions a ticket,
     * a case or a reference. Asserted rather than assumed, because a dropped column
     * that something still selects is a runtime error on a live conversation.
     */
    const id = await seedAlice();
    const cols = await testDb.execute(
      sql`SELECT column_name FROM information_schema.columns WHERE table_name = 'fin_conversations'`,
    );
    const names = (cols.rows as any[]).map((r) => r.column_name);
    expect(names).not.toContain("ticket_reference");

    const loaded = await fin.loadConversationById(ALICE, id);
    expect(Object.keys(loaded ?? {})).not.toContain("escalatedTicketReference");
    expect(Object.keys((await fin.listConversations(ALICE))[0])).not.toContain("ticketReference");
  });

  it("deletes the messages when a conversation is deleted", async () => {
    const id = await seedAlice();
    await testDb.execute(sql`DELETE FROM fin_conversations WHERE id = ${id}`);
    const left = await testDb.execute(
      sql`SELECT COUNT(*) AS n FROM fin_messages WHERE conversation_id = ${id}`,
    );
    // ON DELETE CASCADE, so closing an account does not strand its messages.
    expect(Number((left.rows as any[])[0].n)).toBe(0);
  });
});

describe("what is replayed to the model", () => {
  it("sends the most recent turns, oldest first", () => {
    const turns = Array.from({ length: 30 }, (_, i) => ({
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      text: `turn ${i}`,
      createdAt: new Date().toISOString(),
    }));
    const forModel = fin.historyForModel(turns);
    expect(forModel.length).toBe(fin.MODEL_HISTORY_TURNS);
    expect(forModel[0].text).toBe(`turn ${30 - fin.MODEL_HISTORY_TURNS}`);
    expect(forModel[forModel.length - 1].text).toBe("turn 29");
  });

  it("drops the storage-only fields", () => {
    const forModel = fin.historyForModel([
      { role: "assistant", text: "x", createdAt: new Date().toISOString(), degraded: true },
    ]);
    // The model has no use for `degraded` and `createdAt` is supplied separately as
    // part of the dated context block.
    expect(Object.keys(forModel[0]).sort()).toEqual(["role", "text"]);
  });
});
