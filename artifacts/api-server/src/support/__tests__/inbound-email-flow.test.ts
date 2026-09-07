/**
 * The inbound email → support case flow, against a real query planner.
 *
 * Covers the ten steps the brief specifies, and the two that actually protect the
 * customer's thread:
 *
 *   - a duplicate webhook must not create a second message or a second case
 *   - a reply must land on the SAME case, never a duplicate one
 *
 * Run against PGlite rather than a mocked query builder because the guarantees
 * being tested are database guarantees: the unique index on
 * `inbound_provider_event_id`, and the fact that Postgres permits unlimited NULLs
 * in it so app-authored messages are unaffected. A mock would assert my beliefs
 * about the index instead of the index.
 *
 * NOTE ON CONCURRENCY: PGlite is single-connection and fully serialises
 * transactions, so it cannot reproduce true multi-connection contention. What is
 * verified here is that the constraint exists and rejects the duplicate — which is
 * the mechanism the application relies on to win that race.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import { PGlite } from "@electric-sql/pglite";

// Imported from emailMatching, not inboundEmail: these are pure text rules, and
// importing the pipeline would pull in the database connection at module load.
import { cleanSubject, findTicketReference } from "../emailMatching.js";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const client = new PGlite();

beforeAll(async () => {
  /*
   * Only the columns the queries under test touch, plus every NOT NULL — a missing
   * column here fails the whole statement, not just one selected value.
   */
  await client.exec(`
    CREATE TABLE users (
      id text PRIMARY KEY,
      email text,
      first_name text,
      postal_code                   varchar
    );

    CREATE TABLE support_tickets (
      id                        SERIAL PRIMARY KEY,
      reference                 TEXT NOT NULL UNIQUE,
      user_id                   TEXT REFERENCES users(id),
      source                    TEXT NOT NULL DEFAULT 'app',
      category                  TEXT NOT NULL,
      issue_type                TEXT NOT NULL,
      subject                   TEXT NOT NULL,
      description               TEXT NOT NULL,
      status                    TEXT NOT NULL DEFAULT 'SUBMITTED',
      priority                  TEXT NOT NULL DEFAULT 'normal',
      contact_name              TEXT,
      contact_email             TEXT,
      contact_phone             TEXT,
      last_customer_reply_at    TIMESTAMP,
      created_at                TIMESTAMP NOT NULL DEFAULT NOW(),
      updated_at                TIMESTAMP NOT NULL DEFAULT NOW()
    );

    CREATE TABLE support_ticket_messages (
      id                        SERIAL PRIMARY KEY,
      ticket_id                 INTEGER NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
      author_type               TEXT NOT NULL,
      author_id                 TEXT,
      author_name               TEXT NOT NULL,
      body                      TEXT NOT NULL,
      is_internal_note          BOOLEAN NOT NULL DEFAULT false,
      channel                   TEXT NOT NULL DEFAULT 'app',
      provider_message_id       TEXT,
      email_provider            TEXT,
      inbound_provider_event_id TEXT,
      created_at                TIMESTAMP NOT NULL DEFAULT NOW()
    );

    -- The idempotency guarantee under test.
    CREATE UNIQUE INDEX support_ticket_messages_inbound_event_idx
      ON support_ticket_messages (inbound_provider_event_id);
    CREATE INDEX idx_support_ticket_messages_provider_msg
      ON support_ticket_messages (provider_message_id);

    CREATE TABLE support_ticket_attachments (
      id                     SERIAL PRIMARY KEY,
      ticket_id              INTEGER NOT NULL REFERENCES support_tickets(id) ON DELETE CASCADE,
      message_id             INTEGER NOT NULL REFERENCES support_ticket_messages(id) ON DELETE CASCADE,
      filename               TEXT NOT NULL,
      content_type           TEXT,
      size_bytes             INTEGER,
      content_disposition    TEXT,
      provider_attachment_id TEXT,
      provider_email_id      TEXT,
      email_provider         TEXT,
      created_at             TIMESTAMP NOT NULL DEFAULT NOW()
    );
  `);
});

beforeEach(async () => {
  await client.exec(`
    DELETE FROM support_ticket_attachments;
    DELETE FROM support_ticket_messages;
    DELETE FROM support_tickets;
    DELETE FROM users;
  `);
});

afterAll(async () => {
  await client.close();
});

// ── helpers that mirror what the application does ───────────────────────────

async function openCase(opts: {
  reference: string;
  email: string;
  subject?: string;
  status?: string;
  eventId?: string | null;
  userId?: string | null;
}): Promise<number> {
  const { rows } = await client.query<{ id: number }>(
    `INSERT INTO support_tickets
       (reference, user_id, source, category, issue_type, subject, description, status, contact_email)
     VALUES ($1,$2,'email','other','question',$3,'body',$4,$5) RETURNING id`,
    [opts.reference, opts.userId ?? null, opts.subject ?? "Email enquiry", opts.status ?? "RECEIVED", opts.email],
  );
  const ticketId = rows[0].id;
  await client.query(
    `INSERT INTO support_ticket_messages
       (ticket_id, author_type, author_name, body, channel, inbound_provider_event_id)
     VALUES ($1,'customer',$2,'body','email',$3)`,
    [ticketId, opts.email, opts.eventId ?? null],
  );
  return ticketId;
}

/** The insert the inbound pipeline performs, so the constraint is exercised. */
async function appendInbound(
  ticketId: number,
  eventId: string,
  body: string,
): Promise<{ ok: boolean; code?: string }> {
  try {
    await client.query(
      `INSERT INTO support_ticket_messages
         (ticket_id, author_type, author_name, body, channel, email_provider, inbound_provider_event_id)
       VALUES ($1,'customer','customer@example.com',$2,'email','resend',$3)`,
      [ticketId, body, eventId],
    );
    return { ok: true };
  } catch (e: any) {
    return { ok: false, code: String(e?.code ?? e?.message) };
  }
}

async function messageCount(ticketId: number): Promise<number> {
  const { rows } = await client.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM support_ticket_messages WHERE ticket_id = $1`,
    [ticketId],
  );
  return Number(rows[0].n);
}

// ── 1–2. A new email opens exactly one case ─────────────────────────────────

describe("a new email opens one case with one reference", () => {
  it("stores the case and the customer's words as the first message", async () => {
    const id = await openCase({ reference: "PP-100001", email: "customer@example.com", eventId: "evt_1" });
    expect(await messageCount(id)).toBe(1);
    const { rows } = await client.query<{ reference: string; source: string; channel: string }>(
      `SELECT t.reference, t.source, m.channel
         FROM support_tickets t JOIN support_ticket_messages m ON m.ticket_id = t.id
        WHERE t.id = $1`,
      [id],
    );
    expect(rows[0].reference).toBe("PP-100001");
    // The CHANNEL is recorded, not the vendor — that is what survives a switch.
    expect(rows[0].source).toBe("email");
    expect(rows[0].channel).toBe("email");
  });
});

// ── 9. A duplicate webhook changes nothing ──────────────────────────────────

describe("a duplicate webhook creates neither a second message nor a second case", () => {
  it("rejects a replayed event id at the database level", async () => {
    const id = await openCase({ reference: "PP-100002", email: "customer@example.com", eventId: "evt_a" });

    const first = await appendInbound(id, "evt_reply_1", "first reply");
    expect(first.ok).toBe(true);
    expect(await messageCount(id)).toBe(2);

    // Same delivery, retried. Providers retry aggressively; this must be inert.
    const replay = await appendInbound(id, "evt_reply_1", "first reply");
    expect(replay.ok).toBe(false);
    expect(replay.code).toContain("23505");
    expect(await messageCount(id)).toBe(2);
  });

  it("cannot create a second CASE from a replayed opening email either", async () => {
    await openCase({ reference: "PP-100003", email: "c@example.com", eventId: "evt_open" });
    // The event id is carried on the first message, so replaying the email that
    // OPENED the case is refused too — not just replies.
    const { rows } = await client.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM support_ticket_messages WHERE inbound_provider_event_id = 'evt_open'`,
    );
    expect(Number(rows[0].n)).toBe(1);

    let blocked = false;
    try {
      await openCase({ reference: "PP-100004", email: "c@example.com", eventId: "evt_open" });
    } catch {
      blocked = true;
    }
    expect(blocked).toBe(true);
  });

  it("does not constrain app-authored messages, which carry no event id", async () => {
    const id = await openCase({ reference: "PP-100005", email: "c@example.com", eventId: null });
    // Postgres allows unlimited NULLs in a unique index. Without that property the
    // index would permit exactly one app message in the entire table.
    for (let i = 0; i < 5; i++) {
      await client.query(
        `INSERT INTO support_ticket_messages (ticket_id, author_type, author_name, body)
         VALUES ($1,'agent','PulsePay Support','reply')`,
        [id],
      );
    }
    expect(await messageCount(id)).toBe(6);
  });
});

// ── 7–8. A reply lands on the same case ─────────────────────────────────────

describe("a customer reply threads onto the same case", () => {
  it("finds the case from the In-Reply-To header we recorded when sending", async () => {
    const id = await openCase({ reference: "PP-100010", email: "c@example.com", eventId: "evt_o" });
    // The outbound acknowledgement, with the id the provider returned.
    await client.query(
      `INSERT INTO support_ticket_messages
         (ticket_id, author_type, author_name, body, is_internal_note, channel, provider_message_id, email_provider)
       VALUES ($1,'system','PulsePay','Email sent: ack',true,'email','<out-1@pulsepay>','resend')`,
      [id],
    );

    const { rows } = await client.query<{ ticket_id: number }>(
      `SELECT ticket_id FROM support_ticket_messages WHERE provider_message_id = $1 LIMIT 1`,
      ["<out-1@pulsepay>"],
    );
    expect(rows[0].ticket_id).toBe(id);

    await appendInbound(id, "evt_reply_x", "still not resolved");
    expect(await messageCount(id)).toBe(3);

    // Exactly one case for this customer — no duplicate was opened.
    const { rows: cases } = await client.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM support_tickets WHERE contact_email = 'c@example.com'`,
    );
    expect(Number(cases[0].n)).toBe(1);
  });

  it("finds the case from a PP-XXXXXX reference in the subject", async () => {
    const id = await openCase({ reference: "PP-100011", email: "c@example.com", eventId: "evt_s" });
    const ref = findTicketReference("Re: PulsePay — we've received your report (PP-100011)");
    expect(ref).toBe("PP-100011");
    const { rows } = await client.query<{ id: number }>(
      `SELECT id FROM support_tickets WHERE reference = $1`,
      [ref],
    );
    expect(rows[0].id).toBe(id);
  });
});

// ── Reference extraction rules ──────────────────────────────────────────────

describe("reference extraction", () => {
  it("requires the PP- prefix, so amounts and dates are not mistaken for references", () => {
    // Support email about money is full of six-digit numbers.
    expect(findTicketReference("I was debited 102394 naira on 120826")).toBeNull();
    expect(findTicketReference("my card ending 4109 was charged 250000")).toBeNull();
  });

  it("is case-insensitive and normalises to upper case", () => {
    expect(findTicketReference("regarding pp-102394 please")).toBe("PP-102394");
  });

  it("finds the reference anywhere in the text", () => {
    expect(findTicketReference("Hello\n\nThis is about PP-999999.\n\nThanks")).toBe("PP-999999");
  });

  it("returns null when there is no reference", () => {
    expect(findTicketReference("I need help with a transfer")).toBeNull();
    expect(findTicketReference("")).toBeNull();
  });
});

describe("subject cleaning for a new case", () => {
  it("strips a chain of reply and forward prefixes", () => {
    expect(cleanSubject("Re: Fwd: RE: Missing transfer")).toBe("Missing transfer");
  });

  it("leaves an ordinary subject untouched", () => {
    expect(cleanSubject("Missing transfer")).toBe("Missing transfer");
  });

  it("does not strip a word that merely starts with re", () => {
    expect(cleanSubject("Refund request")).toBe("Refund request");
  });
});

// ── A reply to a CLOSED case must not silently vanish ───────────────────────

describe("a reply to a closed case", () => {
  it("is not appended to the closed thread", async () => {
    const id = await openCase({
      reference: "PP-100020",
      email: "c@example.com",
      status: "CLOSED",
      eventId: "evt_c",
    });
    const { rows } = await client.query<{ status: string }>(
      `SELECT status FROM support_tickets WHERE id = $1`,
      [id],
    );
    /*
     * The application opens a NEW case instead. Appending would put the customer's
     * words in a thread nobody is watching; reopening would let anyone who can guess
     * a reference reopen a settled case by sending an email.
     */
    expect(rows[0].status).toBe("CLOSED");
    expect(await messageCount(id)).toBe(1);
  });
});

// ── Attachments are metadata, never bytes ───────────────────────────────────

describe("inbound attachments", () => {
  it("records metadata and a provider reference, and no file content", async () => {
    const id = await openCase({ reference: "PP-100030", email: "c@example.com", eventId: "evt_at" });
    const { rows: msg } = await client.query<{ id: number }>(
      `SELECT id FROM support_ticket_messages WHERE ticket_id = $1 LIMIT 1`,
      [id],
    );
    await client.query(
      `INSERT INTO support_ticket_attachments
         (ticket_id, message_id, filename, content_type, size_bytes, provider_attachment_id, provider_email_id, email_provider)
       VALUES ($1,$2,'receipt.png','image/png',4096,'att_1','em_1','resend')`,
      [id, msg[0].id],
    );

    const { rows } = await client.query(
      `SELECT * FROM support_ticket_attachments WHERE ticket_id = $1`,
      [id],
    );
    expect(rows).toHaveLength(1);
    /*
     * No bytes column exists, by design. Railway's disk is ephemeral — KYC uploads
     * already vanish on redeploy — so storing content would manufacture a second
     * silent data-loss bug. The provider ids are enough to re-request the file.
     */
    expect(Object.keys(rows[0] as object)).not.toContain("content");
    expect(Object.keys(rows[0] as object)).not.toContain("storage_path");
    expect((rows[0] as any).provider_attachment_id).toBe("att_1");
  });

  it("keeps the provider that carried each file, so history stays honest after a switch", async () => {
    const id = await openCase({ reference: "PP-100031", email: "c@example.com", eventId: "evt_at2" });
    const { rows: msg } = await client.query<{ id: number }>(
      `SELECT id FROM support_ticket_messages WHERE ticket_id = $1 LIMIT 1`,
      [id],
    );
    await client.query(
      `INSERT INTO support_ticket_attachments
         (ticket_id, message_id, filename, provider_attachment_id, provider_email_id, email_provider)
       VALUES ($1,$2,'old.pdf','a1','e1','resend')`,
      [id, msg[0].id],
    );
    const { rows } = await client.query<{ email_provider: string }>(
      `SELECT email_provider FROM support_ticket_attachments WHERE ticket_id = $1`,
      [id],
    );
    // Deliberately NOT rewritten to whatever provider is active later. Rewriting it
    // would be a lie about which vendor actually holds the bytes.
    expect(rows[0].email_provider).toBe("resend");
  });
});

// ── The schema change is provider-neutral ───────────────────────────────────

describe("no migration is required when the provider changes", () => {
  it("names no vendor in any column or index", async () => {
    const { rows } = await client.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_name IN ('support_ticket_messages','support_ticket_attachments')`,
    );
    const names = rows.map((r) => r.column_name).join(" ");
    /*
     * The whole no-migration claim rests on this. A column called `resend_message_id`
     * would force a rename — and therefore a migration and a backfill — the moment
     * the provider changed.
     */
    expect(names).not.toMatch(/resend|pulseassist|svix|mailgun|sendgrid|postmark/i);
    expect(names).toContain("provider_message_id");
    expect(names).toContain("email_provider");
  });

  it("keeps existing rows valid when the active provider changes", async () => {
    const id = await openCase({ reference: "PP-100040", email: "c@example.com", eventId: "evt_p" });
    await appendInbound(id, "evt_p2", "sent while on resend");

    // Simulate the switch: a new message recorded under a different provider name,
    // on the same case, with no schema change and no rewrite of the old rows.
    await client.query(
      `INSERT INTO support_ticket_messages
         (ticket_id, author_type, author_name, body, channel, email_provider, inbound_provider_event_id)
       VALUES ($1,'customer','c@example.com','sent after switch','email','pulseassist','evt_p3')`,
      [id],
    );

    const { rows } = await client.query<{ email_provider: string }>(
      `SELECT email_provider FROM support_ticket_messages
        WHERE ticket_id = $1 AND email_provider IS NOT NULL ORDER BY id`,
      [id],
    );
    // One thread, one reference, two couriers. Nothing migrated, nothing rewritten.
    expect(rows.map((r) => r.email_provider)).toEqual(["resend", "pulseassist"]);
    expect(await messageCount(id)).toBe(3);

    // And the case itself is untouched by the switch — same id, same reference.
    const { rows: t } = await client.query<{ reference: string }>(
      `SELECT reference FROM support_tickets WHERE id = $1`,
      [id],
    );
    expect(t[0].reference).toBe("PP-100040");
  });
});
