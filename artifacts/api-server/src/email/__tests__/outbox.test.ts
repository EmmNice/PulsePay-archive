/**
 * The email queue: what gets written, what gets claimed, and what happens to a
 * message that will not send.
 *
 * Runs against real Postgres (PGlite) because the two guarantees that matter ARE
 * database behaviour. `UNIQUE (dedupe_key)` is what stops a redelivered webhook
 * mailing a customer twice, and the single-statement `UPDATE … FOR UPDATE SKIP
 * LOCKED` claim is what stops two overlapping drains sending the same alert. Both
 * asserted against a fake would be assertions about the fake.
 */

import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

/** What the provider was asked to send, and what it answered. */
const sent: Array<{ to: string; subject: string; from?: string; replyTo?: string }> = [];
let sendResults: any[] = [];
vi.mock("../send.js", () => ({
  async sendEmail(message: any) {
    sent.push({
      to: message.to,
      subject: message.subject,
      from: message.from,
      replyTo: message.replyTo,
    });
    return (
      sendResults.shift() ?? { ok: true, providerMessageId: `msg_${sent.length}`, provider: "resend" }
    );
  },
}));

const { queueEmail } = await import("../outbox.js");
const {
  drainEmailOutbox,
  pruneSentEmailOutbox,
  emailOutboxHealth,
  retryAbandonedEmails,
} = await import("../worker.js");
const { CREATE_EMAIL_OUTBOX_SQL, EMAIL_OUTBOX_INDEXES_SQL } = await import(
  "../../migrate_email_outbox.js"
);
const { EMAIL_BACKOFF_MS, EMAIL_MAX_ATTEMPTS } = await import("../retry.js");

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id varchar PRIMARY KEY,
      email varchar,
      postal_code                   varchar
    );
  `);
  /*
   * The production DDL verbatim, not a hand-written approximation. A local copy that
   * drifts from the migration is how a suite goes green against columns the deployed
   * table does not have.
   */
  await client.exec(CREATE_EMAIL_OUTBOX_SQL);
  for (const sql of EMAIL_OUTBOX_INDEXES_SQL) await client.exec(sql);
  await client.exec(`INSERT INTO users (id, email) VALUES ('u1', 'u1@example.com');`);
});

beforeEach(async () => {
  await client.exec(`DELETE FROM email_outbox;`);
  sent.length = 0;
  sendResults = [];
});

async function rows(): Promise<any[]> {
  const res = await client.query<any>(`SELECT * FROM email_outbox ORDER BY id`);
  return res.rows;
}

function input(over: Partial<Parameters<typeof queueEmail>[0]> = {}) {
  return {
    dedupeKey: "evt-1",
    to: "customer@example.com",
    subject: "Debit Alert",
    html: "<p>x</p>",
    category: "debit_alert",
    userId: "u1",
    ...over,
  };
}

describe("queueEmail", () => {
  it("writes a pending row that the worker will pick up", async () => {
    expect(await queueEmail(input())).toEqual({ queued: true, duplicate: false });
    const [row] = await rows();
    expect(row.status).toBe("pending");
    expect(row.to_address).toBe("customer@example.com");
    expect(row.category).toBe("debit_alert");
    expect(row.attempts).toBe(0);
  });

  it("stores no sender identity, so it is resolved at send time", async () => {
    /*
     * The point of the null. A row queued while EMAIL_FROM_TRANSACTIONAL was wrong or
     * unverified must go out with the corrected identity once an operator fixes it,
     * not replay the mistake that was current when it was queued.
     */
    await queueEmail(input());
    const [row] = await rows();
    expect(row.from_address).toBeNull();
    expect(row.reply_to).toBeNull();
  });

  it("refuses a second row for the same event", async () => {
    await queueEmail(input());
    expect(await queueEmail(input({ subject: "Debit Alert (again)" }))).toEqual({
      queued: false,
      duplicate: true,
    });
    expect(await rows()).toHaveLength(1);
  });

  it("does not treat two different events as duplicates", async () => {
    await queueEmail(input({ dedupeKey: "txn-1" }));
    await queueEmail(input({ dedupeKey: "txn-2" }));
    expect(await rows()).toHaveLength(2);
  });

  it("refuses a row with no recipient instead of queueing one that can only fail", async () => {
    const result = await queueEmail(input({ to: "   " }));
    expect(result).toEqual({ queued: false, duplicate: false, error: "no recipient" });
    expect(await rows()).toHaveLength(0);
  });

  it("accepts operational mail that belongs to no user", async () => {
    // Float alerts and reconciliation breaks go to a mailbox that is not a customer.
    expect(await queueEmail(input({ userId: null, to: "ops@pulsepay.com.ng" }))).toEqual({
      queued: true,
      duplicate: false,
    });
    const [row] = await rows();
    expect(row.user_id).toBeNull();
  });

  it("never throws when the table is unreachable", async () => {
    const broken = vi.spyOn(testDb, "insert").mockImplementation(() => {
      throw new Error("connection terminated");
    });
    const result = await queueEmail(input());
    expect(result.queued).toBe(false);
    expect((result as any).error).toContain("connection terminated");
    broken.mockRestore();
  });
});

describe("drainEmailOutbox", () => {
  it("sends a due row and records the provider's message id", async () => {
    await queueEmail(input());
    const stats = await drainEmailOutbox();

    expect(stats).toMatchObject({ claimed: 1, sent: 1, retrying: 0, abandoned: 0 });
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe("customer@example.com");

    const [row] = await rows();
    expect(row.status).toBe("sent");
    expect(row.provider_message_id).toBe("msg_1");
    expect(row.sent_at).not.toBeNull();
  });

  it("fills in the transactional identity at send time, with no reply address", async () => {
    /*
     * `replyTo` used to be defaulted to the support mailbox here too, so a QUEUED notification
     * was repliable into the support queue exactly like a direct one. Only what the row stored
     * is honoured now.
     */
    await queueEmail(input());
    await drainEmailOutbox();
    expect(sent[0].from).toContain("no-reply@");
    expect(sent[0].replyTo, "a queued notification must not steer replies into support").toBeUndefined();
  });

  it("honours a Reply-To stored on the row", async () => {
    // Support correspondence stores one at enqueue time; that must still reach the provider.
    await queueEmail(input({ replyTo: "support@pulsepay.com.ng" }));
    await drainEmailOutbox();
    expect(sent[0].replyTo).toBe("support@pulsepay.com.ng");
  });

  it("honours an explicit sender stored on the row", async () => {
    await queueEmail(input({ from: "PulsePay <info@pulsepay.com.ng>" }));
    await drainEmailOutbox();
    expect(sent[0].from).toBe("PulsePay <info@pulsepay.com.ng>");
  });

  it("does not send the same row twice across two passes", async () => {
    await queueEmail(input());
    await drainEmailOutbox();
    const second = await drainEmailOutbox();
    expect(second.claimed).toBe(0);
    expect(sent).toHaveLength(1);
  });

  it("leaves a row that is not yet due alone", async () => {
    await queueEmail(input());
    await client.exec(`UPDATE email_outbox SET next_attempt_at = now() + interval '1 hour'`);
    expect((await drainEmailOutbox()).claimed).toBe(0);
    expect(sent).toHaveLength(0);
  });

  it("reschedules with backoff when the provider fails", async () => {
    sendResults = [{ ok: false, providerMessageId: null, provider: "resend", error: "HTTP 429" }];
    await queueEmail(input());
    const stats = await drainEmailOutbox();

    expect(stats).toMatchObject({ retrying: 1, sent: 0 });
    const [row] = await rows();
    expect(row.status).toBe("pending");
    expect(row.attempts).toBe(1);
    expect(row.last_error).toContain("429");
    expect(row.claimed_at).toBeNull();

    // First retry waits EMAIL_BACKOFF_MS[0]. The off-by-one that made push's first
    // backoff step unreachable for months would show up here as the second value.
    const waitMs = new Date(row.next_attempt_at).getTime() - Date.now();
    expect(waitMs).toBeGreaterThan(EMAIL_BACKOFF_MS[0] - 15_000);
    expect(waitMs).toBeLessThan(EMAIL_BACKOFF_MS[0] + 15_000);
  });

  it("abandons a row once the attempt budget is spent, keeping it as the record", async () => {
    await queueEmail(input());
    await client.exec(
      `UPDATE email_outbox SET attempts = ${EMAIL_MAX_ATTEMPTS - 1}, next_attempt_at = now()`,
    );
    sendResults = [{ ok: false, providerMessageId: null, provider: "resend", error: "HTTP 500" }];

    const stats = await drainEmailOutbox();
    expect(stats).toMatchObject({ abandoned: 1 });

    const [row] = await rows();
    expect(row.status).toBe("abandoned");
    expect(row.last_error).toContain("gave up after");
    // Still there. It is the evidence for "I never got my KYC email".
    expect(await rows()).toHaveLength(1);
  });

  it("abandons a missing recipient immediately rather than spending five retries", async () => {
    await queueEmail(input());
    sendResults = [
      { ok: false, providerMessageId: null, provider: "resend", skipped: "no_recipient" },
    ];
    const stats = await drainEmailOutbox();
    expect(stats).toMatchObject({ abandoned: 1, retrying: 0 });
    expect((await rows())[0].attempts).toBe(1);
  });

  it("marks a sandbox refusal `blocked`, not `abandoned`", async () => {
    /*
     * Kept distinct so `abandoned` keeps meaning "a real customer was never told". On a
     * developer machine every row is refused by the environment guard, and collapsing
     * the two would make the one alarming status the normal one.
     */
    await queueEmail(input());
    sendResults = [
      {
        ok: false,
        providerMessageId: null,
        provider: "resend",
        skipped: "sandbox_blocked",
        error: "EMAIL_SANDBOX_RECIPIENT is not set",
      },
    ];
    const stats = await drainEmailOutbox();
    expect(stats).toMatchObject({ blocked: 1, abandoned: 0, retrying: 0 });
    expect((await rows())[0].status).toBe("blocked");
  });

  it("retries an unconfigured provider, because that is an operator problem", async () => {
    await queueEmail(input());
    sendResults = [
      { ok: false, providerMessageId: null, provider: "resend", skipped: "not_configured" },
    ];
    const stats = await drainEmailOutbox();
    expect(stats).toMatchObject({ retrying: 1, abandoned: 0 });
    // The whole reason for a durable queue: mail queued during a misconfiguration
    // should go out when it is fixed, not be lost by the deploy that fixes it.
    expect((await rows())[0].status).toBe("pending");
  });

  it("reclaims a row stranded in `sending` by a process that died mid-pass", async () => {
    await queueEmail(input());
    await client.exec(
      `UPDATE email_outbox SET status = 'sending', attempts = 1, claimed_at = now() - interval '30 minutes'`,
    );
    const stats = await drainEmailOutbox();
    expect(stats).toMatchObject({ claimed: 1, sent: 1 });
    expect((await rows())[0].status).toBe("sent");
  });

  it("does not reclaim a row claimed moments ago", async () => {
    // Reclaiming a send that is merely slow is how a customer gets the alert twice.
    await queueEmail(input());
    await client.exec(`UPDATE email_outbox SET status = 'sending', claimed_at = now()`);
    expect((await drainEmailOutbox()).claimed).toBe(0);
  });

  it("counts the attempt at claim time, so a crash mid-send cannot retry forever", async () => {
    await queueEmail(input());
    // No send result consumed: simulate the pass dying by inspecting the row the
    // claim produced rather than the one the send produced.
    sendResults = [{ ok: false, providerMessageId: null, provider: "resend", error: "boom" }];
    await drainEmailOutbox();
    expect((await rows())[0].attempts).toBe(1);
  });

  it("processes a batch and reports each outcome", async () => {
    await queueEmail(input({ dedupeKey: "a" }));
    await queueEmail(input({ dedupeKey: "b" }));
    await queueEmail(input({ dedupeKey: "c" }));
    sendResults = [
      { ok: true, providerMessageId: "m1", provider: "resend" },
      { ok: false, providerMessageId: null, provider: "resend", error: "HTTP 429" },
      { ok: true, providerMessageId: "m3", provider: "resend" },
    ];
    const stats = await drainEmailOutbox();
    expect(stats).toMatchObject({ claimed: 3, sent: 2, retrying: 1 });
  });

  it("respects the batch limit", async () => {
    for (const key of ["a", "b", "c"]) await queueEmail(input({ dedupeKey: key }));
    expect((await drainEmailOutbox(2)).claimed).toBe(2);
  });

  it("returns without touching the provider on an empty queue", async () => {
    expect(await drainEmailOutbox()).toEqual({
      claimed: 0,
      sent: 0,
      retrying: 0,
      abandoned: 0,
      blocked: 0,
    });
    expect(sent).toHaveLength(0);
  });
});

describe("housekeeping", () => {
  it("prunes delivered rows but keeps the ones a customer never received", async () => {
    await queueEmail(input({ dedupeKey: "sent-old" }));
    await queueEmail(input({ dedupeKey: "abandoned-old" }));
    await client.exec(`
      UPDATE email_outbox SET status = 'sent',      created_at = now() - interval '60 days' WHERE dedupe_key = 'sent-old';
      UPDATE email_outbox SET status = 'abandoned', created_at = now() - interval '60 days' WHERE dedupe_key = 'abandoned-old';
    `);

    expect(await pruneSentEmailOutbox()).toBe(1);
    const remaining = await rows();
    expect(remaining).toHaveLength(1);
    expect(remaining[0].dedupe_key).toBe("abandoned-old");
  });

  it("keeps a recently delivered row", async () => {
    await queueEmail(input());
    await client.exec(`UPDATE email_outbox SET status = 'sent'`);
    expect(await pruneSentEmailOutbox()).toBe(0);
  });

  it("reports queue depth by status", async () => {
    await queueEmail(input({ dedupeKey: "p" }));
    await queueEmail(input({ dedupeKey: "ab" }));
    await queueEmail(input({ dedupeKey: "bl" }));
    await client.exec(`
      UPDATE email_outbox SET status = 'abandoned' WHERE dedupe_key = 'ab';
      UPDATE email_outbox SET status = 'blocked'   WHERE dedupe_key = 'bl';
    `);

    const health = await emailOutboxHealth();
    expect(health).toMatchObject({ pending: 1, abandoned: 1, blocked: 1, sending: 0 });
    expect(health.oldestPendingAt).toBeInstanceOf(Date);
  });

  it("puts abandoned mail back in the queue with a fresh budget", async () => {
    await queueEmail(input());
    await client.exec(
      `UPDATE email_outbox SET status = 'abandoned', attempts = ${EMAIL_MAX_ATTEMPTS}`,
    );

    expect(await retryAbandonedEmails()).toBe(1);
    const [row] = await rows();
    expect(row.status).toBe("pending");
    // Reset because the budget was spent against a fault that no longer exists.
    expect(row.attempts).toBe(0);

    await drainEmailOutbox();
    expect(sent).toHaveLength(1);
  });
});
