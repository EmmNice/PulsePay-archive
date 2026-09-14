/**
 * The guarantees a live conversation rests on, against a real Postgres.
 *
 * Ordering, dedup and "closed is terminal" are all enforced in SQL — a row-locked allocator, two
 * partial unique indexes and a conditional UPDATE. A mock would assert the shape of a query object
 * instead of what Postgres actually does with it, which for a concurrency guarantee is no test at
 * all. PGlite is Postgres compiled to WASM in-process, the same harness the bill tests use.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const pg = new PGlite();

/**
 * A `pg.Pool` shim over PGlite.
 *
 * `connect()` hands back the same underlying connection, which is what makes BEGIN/COMMIT in
 * `appendMessage` behave: PGlite is single-connection, so a transaction opened on it is the
 * transaction every subsequent statement runs inside.
 */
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
  for (const statement of supportAiCommands()) {
    await pg.query(statement);
  }
});

beforeEach(async () => {
  await pg.query(`DELETE FROM support_chat_messages`);
  await pg.query(`DELETE FROM support_chat_sessions`);
});

async function session(userId = "user-1") {
  return store.openSessionFor(userId);
}

describe("opening a conversation", () => {
  it("reuses the customer's open session rather than starting a second", async () => {
    const first = await session();
    const again = await session();
    expect(again.id).toBe(first.id);
  });

  it("starts a fresh one once the last was closed, because closed is terminal", async () => {
    const first = await session();
    await store.closeSession(first.id, "staff-1");

    const next = await session();
    expect(next.id).not.toBe(first.id);
    expect(next.status).toBe("AI");
  });

  it("keeps two customers apart", async () => {
    const a = await session("user-a");
    const b = await session("user-b");
    expect(a.id).not.toBe(b.id);
  });
});

describe("ordering", () => {
  it("numbers messages from one upwards, with no gaps", async () => {
    const s = await session();
    for (const text of ["one", "two", "three"]) {
      await store.appendMessage({ sessionId: s.id, author: "customer", text });
    }

    const messages = await store.messagesSince(s.id, 0);
    expect(messages.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(messages.map((m) => m.text)).toEqual(["one", "two", "three"]);
  });

  it("does not reuse a position when writers interleave", async () => {
    /*
     * The allocator takes a row lock, so concurrent appends to one conversation are serialised. What
     * matters is not which order they land in but that no two share a `seq` — the unique index would
     * otherwise be the thing that noticed, by failing somebody's message.
     */
    const s = await session();
    await Promise.all(
      ["a", "b", "c", "d", "e"].map((text) =>
        store.appendMessage({ sessionId: s.id, author: "customer", text }),
      ),
    );

    const messages = await store.messagesSince(s.id, 0);
    const seqs = messages.map((m) => m.seq);
    expect(seqs).toHaveLength(5);
    expect(new Set(seqs).size).toBe(5);
    expect([...seqs].sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5]);
  });

  it("replays only what a client has not seen, which is the resume path", async () => {
    const s = await session();
    for (const text of ["one", "two", "three", "four"]) {
      await store.appendMessage({ sessionId: s.id, author: "customer", text });
    }

    const missed = await store.messagesSince(s.id, 2);
    expect(missed.map((m) => m.text)).toEqual(["three", "four"]);
    // And a client that is up to date is sent nothing rather than the tail again.
    expect(await store.messagesSince(s.id, 4)).toEqual([]);
  });
});

describe("dedup", () => {
  it("returns the same message when a send is retried with the same token", async () => {
    const s = await session();
    const first = await store.appendMessage({
      sessionId: s.id,
      author: "customer",
      text: "did that go through?",
      clientToken: "token-1",
    });
    const retry = await store.appendMessage({
      sessionId: s.id,
      author: "customer",
      text: "did that go through?",
      clientToken: "token-1",
    });

    expect(retry.deduped).toBe(true);
    expect(retry.message.id).toBe(first.message.id);
    expect(retry.message.seq).toBe(first.message.seq);
    expect(await store.messagesSince(s.id, 0)).toHaveLength(1);
  });

  it("does not burn a sequence number on a retry", async () => {
    const s = await session();
    await store.appendMessage({ sessionId: s.id, author: "customer", text: "one", clientToken: "t1" });
    await store.appendMessage({ sessionId: s.id, author: "customer", text: "one", clientToken: "t1" });
    await store.appendMessage({ sessionId: s.id, author: "customer", text: "two", clientToken: "t2" });

    // A gap here would make a resuming client wait forever for a message that does not exist.
    expect((await store.messagesSince(s.id, 0)).map((m) => m.seq)).toEqual([1, 2]);
  });

  it("treats the same token in a different conversation as a different message", async () => {
    const a = await session("user-a");
    const b = await session("user-b");
    await store.appendMessage({ sessionId: a.id, author: "customer", text: "hello", clientToken: "same" });
    const other = await store.appendMessage({
      sessionId: b.id,
      author: "customer",
      text: "hello",
      clientToken: "same",
    });

    expect(other.deduped).toBe(false);
  });

  it("does not dedup messages that carry no token", async () => {
    // The assistant's and the system's lines have none, and two identical ones are legitimate.
    const s = await session();
    await store.appendMessage({ sessionId: s.id, author: "assistant", text: "Anything else?" });
    await store.appendMessage({ sessionId: s.id, author: "assistant", text: "Anything else?" });
    expect(await store.messagesSince(s.id, 0)).toHaveLength(2);
  });
});

describe("the status ladder", () => {
  it("moves to the queue when the customer asks for a person", async () => {
    const s = await session();
    const waiting = await store.requestAgent(s.id);
    expect(waiting?.status).toBe("WAITING_AGENT");
    expect(waiting?.waitingSince).toBeTruthy();
  });

  it("is idempotent about asking twice", async () => {
    const s = await session();
    const first = await store.requestAgent(s.id);
    const second = await store.requestAgent(s.id);
    expect(second?.status).toBe("WAITING_AGENT");
    /*
     * The clock does not restart, or a customer could keep pushing themselves up the queue by asking
     * again. Compared by VALUE: pg hands back a fresh Date object per row, so identity would fail on
     * two timestamps that are the same instant.
     */
    expect(new Date(second!.waitingSince!).getTime()).toBe(
      new Date(first!.waitingSince!).getTime(),
    );
  });

  it("gives a claim to exactly one agent", async () => {
    const s = await session();
    await store.requestAgent(s.id);

    const results = await Promise.all([
      store.claimSession(s.id, "staff-1", "Ada"),
      store.claimSession(s.id, "staff-2", "Bola"),
    ]);
    const winners = results.filter((r) => r !== null);
    expect(winners).toHaveLength(1);
    expect(["staff-1", "staff-2"]).toContain(winners[0]!.agentStaffId);
  });

  it("refuses to claim something nobody asked for", async () => {
    const s = await session();
    expect(await store.claimSession(s.id, "staff-1", "Ada")).toBeNull();
  });

  it("closes once, and never reopens", async () => {
    const s = await session();
    const closed = await store.closeSession(s.id, "staff-1");
    expect(closed?.status).toBe("CLOSED");
    expect(closed?.closedAt).toBeTruthy();

    // A second close must not rewrite who closed it or when.
    expect(await store.closeSession(s.id, "staff-2")).toBeNull();
    // And there is no path back: requesting an agent on a closed chat changes nothing.
    const after = await store.requestAgent(s.id);
    expect(after?.status).toBe("CLOSED");
  });
});

describe("what the customer is shown", () => {
  it("never reveals the agent's own name", async () => {
    const s = await session();
    await store.requestAgent(s.id);
    await store.claimSession(s.id, "staff-1", "Ada Obi");
    await store.appendMessage({
      sessionId: s.id,
      author: "agent",
      text: "Hi, I can help with that.",
      authorStaffId: "staff-1",
      authorName: "Ada Obi",
    });

    const messages = await store.messagesSince(s.id, 0);
    const fromAgent = messages.find((m) => m.author === "agent")!;
    expect(fromAgent.authorName).toBe("PulsePay Support");
    expect(JSON.stringify(messages)).not.toContain("Ada Obi");

    // …while the audit trail keeps who actually typed it.
    const raw = await pg.query<{ author_name: string; author_staff_id: string }>(
      `SELECT author_name, author_staff_id FROM support_chat_messages WHERE author = 'agent'`,
    );
    expect(raw.rows[0]!.author_name).toBe("Ada Obi");
    expect(raw.rows[0]!.author_staff_id).toBe("staff-1");
  });

  it("titles the conversation from the customer's first words and then leaves it alone", async () => {
    const s = await session();
    await store.appendMessage({ sessionId: s.id, author: "customer", text: "My transfer failed" });
    await store.appendMessage({ sessionId: s.id, author: "customer", text: "and I was debited" });

    const [reloaded] = await store.sessionsFor("user-1");
    expect(reloaded!.title).toBe("My transfer failed");
    // The preview moves with the conversation; the title does not, or the list is unreadable.
    expect(reloaded!.preview).toBe("and I was debited");
  });

  it("lists a customer's chats most recently active first", async () => {
    const first = await session("user-z");
    await store.appendMessage({ sessionId: first.id, author: "customer", text: "older" });
    await store.closeSession(first.id, "staff-1");

    const second = await session("user-z");
    await store.appendMessage({ sessionId: second.id, author: "customer", text: "newer" });

    const list = await store.sessionsFor("user-z");
    expect(list.map((s) => s.id)).toEqual([second.id, first.id]);
  });
});

describe("the agent queue", () => {
  it("puts whoever has waited longest at the front, ahead of claimed conversations", async () => {
    const a = await session("user-a");
    const b = await session("user-b");
    const c = await session("user-c");

    await store.requestAgent(a.id);
    await pg.query(`UPDATE support_chat_sessions SET waiting_since = now() - interval '5 minutes' WHERE id = $1`, [a.id]);
    await store.requestAgent(b.id);
    await store.requestAgent(c.id);
    await store.claimSession(c.id, "staff-1", "Ada");

    const queue = await store.agentQueue();
    expect(queue.map((s) => s.id)).toEqual([a.id, b.id, c.id]);
    expect(queue[2]!.status).toBe("WITH_AGENT");
  });

  it("leaves closed conversations out of it", async () => {
    const s = await session();
    await store.requestAgent(s.id);
    await store.closeSession(s.id, "staff-1");
    expect(await store.agentQueue()).toEqual([]);
  });
});
