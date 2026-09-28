import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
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
  await pg.query(`DELETE FROM support_agent_presence`);
});

async function present(staffId: string, secondsAgo = 0) {
  await pg.query(
    `INSERT INTO support_agent_presence (staff_id, staff_name, last_seen_at)
     VALUES ($1, $2, now() - ($3 || ' seconds')::interval)
     ON CONFLICT (staff_id) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at`,
    [staffId, `Agent ${staffId}`, String(secondsAgo)],
  );
}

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

describe("Start a new chat", () => {
  it("abandons an open AI session and opens a genuinely new one", async () => {
    // openSessionFor would hand the same session back; the button promises a clean thread.
    const first = await session();
    const fresh = await store.startNewSessionFor("user-1");
    expect(fresh.id).not.toBe(first.id);
    expect(fresh.status).toBe("AI");
    expect((await store.sessionById(first.id))?.status).toBe("CLOSED");
  });

  it("abandons a session that was merely waiting for a human", async () => {
    const first = await session();
    await store.requestAgent(first.id);
    const fresh = await store.startNewSessionFor("user-1");
    expect(fresh.id).not.toBe(first.id);
    expect((await store.sessionById(first.id))?.status).toBe("CLOSED");
  });

  it("does NOT end a live agent conversation from under the agent", async () => {
    // A customer opening a new tab must not silently drop an agent who has already joined.
    const first = await session();
    await store.requestAgent(first.id);
    await present("staff-9");
    const claimed = await store.autoAssign(first.id);
    expect(claimed?.status).toBe("WITH_AGENT");

    const same = await store.startNewSessionFor("user-1");
    expect(same.id).toBe(first.id);
    expect(same.status).toBe("WITH_AGENT");
  });

  it("only touches the calling customer's sessions", async () => {
    const mine = await session("user-a");
    const theirs = await session("user-b");
    await store.startNewSessionFor("user-a");
    expect((await store.sessionById(theirs.id))?.status).toBe("AI");
    expect((await store.sessionById(mine.id))?.status).toBe("CLOSED");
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

    expect(await store.closeSession(s.id, "staff-2")).toBeNull();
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

describe("a waiting customer is handed to somebody without anyone pressing anything", () => {
  it("assigns to a present agent", async () => {
    const s = await session();
    await store.requestAgent(s.id);
    await present("staff-1");

    const assigned = await store.autoAssign(s.id);
    expect(assigned?.status).toBe("WITH_AGENT");
    expect(assigned?.agentStaffId).toBe("staff-1");
  });

  it("leaves it in the queue when nobody is there", async () => {
    const s = await session();
    await store.requestAgent(s.id);
    expect(await store.autoAssign(s.id)).toBeNull();
    expect((await store.sessionById(s.id))?.status).toBe("WAITING_AGENT");
  });

  it("ignores an agent whose console stopped polling", async () => {
    const s = await session();
    await store.requestAgent(s.id);
    await present("stale", store.AGENT_PRESENT_WINDOW_SECONDS + 30);
    expect(await store.autoAssign(s.id)).toBeNull();
  });

  it("spreads work rather than always picking the same person", async () => {
    await present("staff-a");
    await present("staff-b");

    const first = await session("user-1");
    await store.requestAgent(first.id);
    const one = await store.autoAssign(first.id);

    const second = await session("user-2");
    await store.requestAgent(second.id);
    const two = await store.autoAssign(second.id);

    expect(one?.agentStaffId).toBeTruthy();
    expect(two?.agentStaffId).toBeTruthy();
    expect(two?.agentStaffId).not.toBe(one?.agentStaffId);
  });

  it("cannot double-assign a conversation somebody already claimed", async () => {
    const s = await session();
    await store.requestAgent(s.id);
    await present("staff-1");
    expect(await store.claimSession(s.id, "human", "Human")).toBeTruthy();
    expect(await store.autoAssign(s.id)).toBeNull();
    expect((await store.sessionById(s.id))?.agentStaffId).toBe("human");
  });
});

describe("an assigned conversation nobody attends goes back in the queue", () => {
  it("releases it when the agent has said nothing and has gone away", async () => {
    const s = await session();
    await store.requestAgent(s.id);
    await present("ghost");
    await store.autoAssign(s.id);
    await present("ghost", 600);

    expect(await store.releaseAbandoned(180)).toEqual([s.id]);
    const after = await store.sessionById(s.id);
    expect(after?.status).toBe("WAITING_AGENT");
    expect(after?.agentStaffId).toBeNull();
  });

  it("leaves a conversation the agent has actually replied in", async () => {
    const s = await session();
    await store.requestAgent(s.id);
    await present("busy");
    await store.autoAssign(s.id);
    await store.appendMessage({ sessionId: s.id, author: "agent", text: "Hello", authorName: "Agent" });
    await present("busy", 600);

    expect(await store.releaseAbandoned(180)).toEqual([]);
    expect((await store.sessionById(s.id))?.status).toBe("WITH_AGENT");
  });

  it("leaves a conversation whose agent is still polling", async () => {
    const s = await session();
    await store.requestAgent(s.id);
    await present("here");
    await store.autoAssign(s.id);

    expect(await store.releaseAbandoned(180)).toEqual([]);
    expect((await store.sessionById(s.id))?.status).toBe("WITH_AGENT");
  });

  it("never touches a closed conversation", async () => {
    const s = await session();
    await store.requestAgent(s.id);
    await present("gone");
    await store.autoAssign(s.id);
    await store.closeSession(s.id, "gone");
    await present("gone", 600);

    expect(await store.releaseAbandoned(180)).toEqual([]);
    expect((await store.sessionById(s.id))?.status).toBe("CLOSED");
  });
});

describe("presence", () => {
  it("is an upsert, so a console polling every few seconds does not grow a table", async () => {
    await store.touchAgentPresence("staff-1", "Ada");
    await store.touchAgentPresence("staff-1", "Ada");
    const { rows } = await pg.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM support_agent_presence`,
    );
    expect(rows[0].n).toBe("1");
  });

  it("keeps the name current, so the queue does not show a stale one", async () => {
    await store.touchAgentPresence("staff-1", "Ada Obi");
    await store.touchAgentPresence("staff-1", "Ada Chukwu");
    const agent = await store.nextAvailableAgent();
    expect(agent?.staffName).toBe("Ada Chukwu");
  });
});
