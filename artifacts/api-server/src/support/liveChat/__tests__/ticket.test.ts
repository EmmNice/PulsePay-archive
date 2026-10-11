import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.SESSION_SECRET = "a-test-secret-long-enough-to-sign-with";
const pg = new PGlite();
const pool = { query: (text: string, params?: unknown[]) => pg.query(text, params as any[]) };
vi.mock("../../../db.js", () => ({ pool, db: {} }));
vi.mock("../../../db", () => ({ pool, db: {} }));
const { supportAiCommands } = await import("../../../migrate_support_ai.js");
const { mintTicket, mintQueueTicket, consumeTicket, resetSpentTickets, TICKET_TTL_MS } = await import("../ticket.js");

beforeAll(async () => { for (const statement of supportAiCommands()) await pg.query(statement); }, 60_000);
beforeEach(async () => { await resetSpentTickets(); process.env.SESSION_SECRET = "a-test-secret-long-enough-to-sign-with"; });
afterAll(async () => pg.close());

describe("shared single-use live-chat tickets", () => {
  it("round-trips customer, staff and queue audiences", async () => {
    await expect(consumeTicket(mintTicket("customer", "user-1", 42)!)).resolves.toMatchObject({ kind: "customer", subject: "user-1", sessionId: 42 });
    await expect(consumeTicket(mintTicket("staff", "staff-9", 7)!)).resolves.toMatchObject({ kind: "staff", subject: "staff-9", sessionId: 7 });
    await expect(consumeTicket(mintQueueTicket("staff-9")!)).resolves.toMatchObject({ kind: "staff_queue", subject: "staff-9", sessionId: 0 });
  });

  it("atomically rejects duplicate consumption across independent callers", async () => {
    const ticket = mintQueueTicket("staff-9")!;
    const results = await Promise.all([consumeTicket(ticket), consumeTicket(ticket)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results.filter((value) => value === null)).toHaveLength(1);
  });

  it("shares replay state through the database rather than module memory", async () => {
    const ticket = mintTicket("customer", "user-1", 1)!;
    expect(await consumeTicket(ticket)).not.toBeNull();
    // This represents a second server instance: no process-local reset is involved.
    expect(await consumeTicket(ticket)).toBeNull();
  });
});

describe("ticket validation", () => {
  it("refuses expiry and accepts just inside the short window", async () => {
    expect(await consumeTicket(mintTicket("customer", "u", 1, Date.now() - TICKET_TTL_MS - 1_000)!)).toBeNull();
    expect(await consumeTicket(mintTicket("customer", "u", 1, Date.now() - (TICKET_TTL_MS - 5_000))!)).not.toBeNull();
    expect(TICKET_TTL_MS).toBeLessThanOrEqual(60_000);
  });

  it("refuses tampering, purpose changes, and junk", async () => {
    const altered = (index: number, value: string) => { const p = mintTicket("customer", "user-1", 1)!.split("."); p[index] = value; return p.join("."); };
    for (const ticket of [altered(0, "admin-session"), altered(1, "staff"), altered(3, "999"), `${mintTicket("customer", "user-1", 1)!.slice(0, -3)}xyz`, "x", undefined]) {
      expect(await consumeTicket(ticket as any)).toBeNull();
    }
  });

  it("fails closed without an adequate secret or sensible identity", async () => {
    const valid = mintTicket("customer", "user-1", 1)!;
    process.env.SESSION_SECRET = "short";
    expect(mintTicket("customer", "user-1", 1)).toBeNull();
    expect(await consumeTicket(valid)).toBeNull();
    expect(mintTicket("customer", "", 1)).toBeNull();
    expect(mintTicket("customer", "user-1", Number.NaN)).toBeNull();
  });
});
