import { beforeEach, afterEach, describe, expect, it } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.SESSION_SECRET = "a-test-secret-long-enough-to-sign-with";

const { mintTicket, mintQueueTicket, consumeTicket, resetSpentTickets, TICKET_TTL_MS } = await import("../ticket.js");

beforeEach(() => resetSpentTickets());
afterEach(() => {
  process.env.SESSION_SECRET = "a-test-secret-long-enough-to-sign-with";
});

describe("a valid ticket", () => {
  it("round-trips the identity it was minted for", () => {
    const ticket = mintTicket("customer", "user-1", 42)!;
    expect(ticket).toBeTruthy();

    const claims = consumeTicket(ticket)!;
    expect(claims).toMatchObject({ kind: "customer", subject: "user-1", sessionId: 42 });
  });

  it("carries the staff kind separately", () => {
    const claims = consumeTicket(mintTicket("staff", "staff-9", 7)!)!;
    expect(claims).toMatchObject({ kind: "staff", subject: "staff-9", sessionId: 7 });
  });

  it("supports an authenticated queue audience without inventing a conversation", () => {
    const claims = consumeTicket(mintQueueTicket("staff-9")!)!;
    expect(claims).toMatchObject({ kind: "staff_queue", subject: "staff-9", sessionId: 0 });
  });
});

describe("single use", () => {
  it("cannot be spent twice", () => {
    const ticket = mintTicket("customer", "user-1", 1)!;
    expect(consumeTicket(ticket)).not.toBeNull();
    expect(consumeTicket(ticket)).toBeNull();
  });

  it("does not let one spent ticket invalidate another", () => {
    const a = mintTicket("customer", "user-1", 1)!;
    const b = mintTicket("customer", "user-1", 1)!;
    expect(consumeTicket(a)).not.toBeNull();
    expect(consumeTicket(b)).not.toBeNull();
  });
});

describe("expiry", () => {
  it("is refused once the window has passed", () => {
    const ticket = mintTicket("customer", "user-1", 1, Date.now() - TICKET_TTL_MS - 1_000)!;
    expect(consumeTicket(ticket)).toBeNull();
  });

  it("is accepted just inside the window", () => {
    const ticket = mintTicket("customer", "user-1", 1, Date.now() - (TICKET_TTL_MS - 5_000))!;
    expect(consumeTicket(ticket)).not.toBeNull();
  });

  it("is short — a long-lived ticket in a URL is the thing being avoided", () => {
    expect(TICKET_TTL_MS).toBeLessThanOrEqual(60_000);
  });
});

describe("what a forged or altered ticket cannot do", () => {
  const valid = () => mintTicket("customer", "user-1", 1)!;

  it("refuses a tampered signature", () => {
    const t = valid();
    expect(consumeTicket(`${t.slice(0, -3)}xyz`)).toBeNull();
  });

  it("refuses a re-pointed session id, which is the interesting attack", () => {
    const t = valid();
    const parts = t.split(".");
    parts[3] = "999";
    expect(consumeTicket(parts.join("."))).toBeNull();
  });

  it("refuses a promoted kind", () => {
    const parts = valid().split(".");
    parts[1] = "staff";
    expect(consumeTicket(parts.join("."))).toBeNull();
  });

  it("refuses a swapped subject", () => {
    const parts = valid().split(".");
    parts[2] = Buffer.from("user-2", "utf8").toString("base64url");
    expect(consumeTicket(parts.join("."))).toBeNull();
  });

  it("refuses an extended expiry", () => {
    const parts = valid().split(".");
    parts[4] = String(Date.now() + 86_400_000);
    expect(consumeTicket(parts.join("."))).toBeNull();
  });

  it("refuses a ticket minted for another purpose", () => {
    const parts = valid().split(".");
    parts[0] = "admin-session";
    expect(consumeTicket(parts.join("."))).toBeNull();
  });

  it("refuses junk without throwing", () => {
    for (const junk of ["", "x", "a.b.c", "a.b.c.d.e.f.g", undefined]) {
      expect(consumeTicket(junk as any)).toBeNull();
    }
  });
});

describe("failing closed", () => {
  it("mints nothing when there is no adequate secret", () => {
    process.env.SESSION_SECRET = "too-short";
    expect(mintTicket("customer", "user-1", 1)).toBeNull();

    delete process.env.SESSION_SECRET;
    expect(mintTicket("customer", "user-1", 1)).toBeNull();
  });

  it("verifies nothing when there is no adequate secret", () => {
    const ticket = mintTicket("customer", "user-1", 1)!;
    process.env.SESSION_SECRET = "too-short";
    expect(consumeTicket(ticket)).toBeNull();
  });

  it("refuses a nonsensical session id at mint time", () => {
    expect(mintTicket("customer", "user-1", Number.NaN)).toBeNull();
    expect(mintTicket("customer", "", 1)).toBeNull();
  });
});
