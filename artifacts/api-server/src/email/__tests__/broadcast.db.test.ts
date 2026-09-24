import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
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
vi.mock("../../db.js", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

const {
  sendBroadcast,
  previewBroadcast,
  validateBroadcast,
  optOutOfBroadcasts,
  optInToBroadcasts,
  broadcastOptOutState,
  BROADCAST_BATCH_SIZE,
  BROADCAST_BATCH_INTERVAL_MS,
  BROADCAST_CATEGORY,
} = await import("../broadcast.js");
const { queueEmail } = await import("../outbox.js");
const { broadcastBodyToHtml } = await import("../../email.js");

const ACTOR = { id: "admin-1", email: "admin@pulsepay.com.ng" };

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id                    varchar PRIMARY KEY,
      email                 varchar UNIQUE,
      first_name            varchar,
      is_verified           boolean NOT NULL DEFAULT false,
      kyc_tier              integer NOT NULL DEFAULT 0,
      /*
       * NOT NULL DEFAULT 'ACTIVE', exactly as the model declares it -- and the reason the literal
       * DDL convention exists. This was declared nullable at first, and every unfiltered test
       * returned zero recipients: resolveAudience filters with NOT (deletion_state IN
       * ('ELIGIBLE_FOR_ERASURE')), and for a NULL that evaluates to NULL rather than true, so every
       * row was excluded. Against the real column it is correct; against a wrong local DDL it
       * looked like a broken audience query.
       */
      deletion_state        varchar NOT NULL DEFAULT 'ACTIVE',
      broadcast_opt_out_at  timestamp,
      created_at            timestamp NOT NULL DEFAULT now()
    );
    CREATE TABLE wallets (
      id       serial PRIMARY KEY,
      user_id  varchar NOT NULL,
      balance  numeric(10,2) NOT NULL DEFAULT 0,
      currency text NOT NULL DEFAULT 'NGN'
    );
    CREATE TABLE virtual_cards (
      id        serial PRIMARY KEY,
      card_id   varchar,
      user_id   varchar NOT NULL,
      currency  varchar NOT NULL DEFAULT 'USD',
      status    varchar NOT NULL DEFAULT 'active'
    );
    CREATE TABLE email_broadcasts (
      id                    serial PRIMARY KEY,
      subject               text NOT NULL,
      body_text             text NOT NULL,
      audience_filter       text NOT NULL,
      audience_description  text NOT NULL,
      status                varchar(16) NOT NULL DEFAULT 'queued',
      recipient_count       integer NOT NULL DEFAULT 0,
      queued_count          integer NOT NULL DEFAULT 0,
      skipped_opt_out_count integer NOT NULL DEFAULT 0,
      created_by            varchar,
      created_by_email      text,
      last_error            text,
      created_at            timestamp NOT NULL DEFAULT now(),
      completed_at          timestamp
    );
    /*
     * ── THE TWO CONSENT TABLES THE LEGACY BROADCASTER NOW CONSULTS ──────────────
     *
     * Added because 'resolveAudience''s 'mailableOnly' predicate gained anti-joins against both. Until
     * then the legacy broadcaster honoured ONLY the global 'users.broadcast_opt_out_at', so a customer
     * who switched off 'promotions' or 'newsletter' through the per-category API kept receiving every
     * legacy broadcast, and a hard-bounced address kept being mailed.
     *
     * Both mirror the drizzle models column for column, including the CHECK that keeps
     * 'email_preferences' to the four OPTIONAL categories — the constraint is what makes "there is no
     * row for a required category" a database fact rather than a convention.
     */
    CREATE TABLE email_preferences (
      id         serial PRIMARY KEY,
      user_id    varchar NOT NULL,
      category   varchar(32) NOT NULL,
      subscribed boolean NOT NULL,
      updated_at timestamp NOT NULL DEFAULT now(),
      CONSTRAINT email_preferences_category_is_optional
        CHECK (category IN ('promotions', 'product_updates', 'newsletter', 'tips'))
    );
    CREATE UNIQUE INDEX idx_email_preferences_user_category
      ON email_preferences (user_id, category);
    CREATE TABLE email_suppressions (
      id         serial PRIMARY KEY,
      email      text NOT NULL,
      reason     varchar(16) NOT NULL,
      detail     text,
      created_at timestamp NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX idx_email_suppressions_email ON email_suppressions (lower(trim(email)));
    CREATE TABLE email_outbox (
      id                  serial PRIMARY KEY,
      dedupe_key          text NOT NULL,
      user_id             varchar,
      to_address          text NOT NULL,
      subject             text NOT NULL,
      html                text NOT NULL,
      text_body           text,
      from_address        text,
      reply_to            text,
      category            varchar(48) NOT NULL,
      status              varchar(16) NOT NULL DEFAULT 'pending',
      attempts            integer NOT NULL DEFAULT 0,
      next_attempt_at     timestamp NOT NULL DEFAULT now(),
      last_error          text,
      provider_message_id text,
      sent_at             timestamp,
      claimed_at          timestamp,
      /*
       * Nullable, exactly as the model declares it. A campaign recipient carries the email_sends row
       * it delivers here, and a broadcast carries NULL — the two share this queue deliberately, so
       * that there is one drain, one retry policy and one place the suppression check happens.
       */
      campaign_send_id    integer,
      created_at          timestamp NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX idx_email_outbox_dedupe ON email_outbox (dedupe_key);
  `);
});

afterAll(async () => {
  await client.close();
});

beforeEach(async () => {
  await client.exec(`
    DELETE FROM email_outbox; DELETE FROM email_broadcasts;
    DELETE FROM virtual_cards; DELETE FROM wallets; DELETE FROM users;
    ALTER SEQUENCE email_broadcasts_id_seq RESTART WITH 1;
    ALTER SEQUENCE email_outbox_id_seq RESTART WITH 1;
  `);
});

async function seedCustomer(
  id: string,
  over: { verified?: boolean; email?: string | null; optedOut?: boolean; kycTier?: number } = {},
) {
  await client.query(
    `INSERT INTO users (id, email, first_name, is_verified, kyc_tier, broadcast_opt_out_at)
     VALUES ($1, $2, 'Ada', $3, $4, $5)`,
    [
      id,
      over.email === undefined ? `${id}@example.com` : over.email,
      over.verified ?? true,
      over.kycTier ?? 1,
      over.optedOut ? new Date() : null,
    ],
  );
}

const outboxRows = async () =>
  (
    await client.query<{
      dedupe_key: string;
      to_address: string;
      category: string;
      next_attempt_at: string;
      user_id: string;
    }>(`SELECT dedupe_key, to_address, category, next_attempt_at, user_id
        FROM email_outbox ORDER BY id`)
  ).rows;

const DRAFT = { subject: "PulsePay now supports X", bodyText: "Hello.\n\nSomething new." };

describe("a broadcast is paced so it cannot starve transactional mail", () => {
  it("staggers next_attempt_at across batches instead of queueing everything for now", async () => {
    for (let i = 0; i < BROADCAST_BATCH_SIZE * 2 + 5; i++) await seedCustomer(`u${i}`);

    await sendBroadcast({ ...DRAFT, filter: {} }, ACTOR);

    const rows = await outboxRows();
    const times = [...new Set(rows.map((r) => new Date(r.next_attempt_at).getTime()))].sort();

    expect(times).toHaveLength(3);
    expect(times[1]! - times[0]!).toBe(BROADCAST_BATCH_INTERVAL_MS);
    expect(times[2]! - times[1]!).toBe(BROADCAST_BATCH_INTERVAL_MS);
  });

  it("puts no more than one batch in the first tick", async () => {
    for (let i = 0; i < 300; i++) await seedCustomer(`u${i}`);

    await sendBroadcast({ ...DRAFT, filter: {} }, ACTOR);

    const rows = await outboxRows();
    const earliest = Math.min(...rows.map((r) => new Date(r.next_attempt_at).getTime()));
    const inFirstTick = rows.filter((r) => new Date(r.next_attempt_at).getTime() === earliest);
    expect(inFirstTick.length).toBeLessThanOrEqual(BROADCAST_BATCH_SIZE);
    expect(BROADCAST_BATCH_SIZE).toBeLessThan(100);
  });

  it("leaves a transactional email queued later still sorting FIRST", async () => {
    for (let i = 0; i < 200; i++) await seedCustomer(`u${i}`);
    await sendBroadcast({ ...DRAFT, filter: {} }, ACTOR);

    await queueEmail({
      dedupeKey: "debit:tx-9001",
      to: "customer@example.com",
      subject: "You sent ₦5,000",
      html: "<p>receipt</p>",
      category: "debit_alert",
    });

    const [first] = (
      await client.query<{ category: string }>(
        `SELECT category FROM email_outbox ORDER BY next_attempt_at ASC, id ASC LIMIT 1`,
      )
    ).rows;
    expect(first?.category).toBe("debit_alert");
  });

  it("tags every row with the one broadcast category, so the header rule can key on it", async () => {
    await seedCustomer("u1");
    await sendBroadcast({ ...DRAFT, filter: {} }, ACTOR);
    const rows = await outboxRows();
    expect(rows.every((r) => r.category === BROADCAST_CATEGORY)).toBe(true);
  });
});

describe("each recipient is queued exactly once", () => {
  it("derives the dedupe key from the campaign and the person, not a clock", async () => {
    await seedCustomer("u1");
    await seedCustomer("u2");

    const result = await sendBroadcast({ ...DRAFT, filter: {} }, ACTOR);
    const keys = (await outboxRows()).map((r) => r.dedupe_key).sort();
    expect(keys).toEqual([`broadcast:${result.broadcastId}:u1`, `broadcast:${result.broadcastId}:u2`]);
  });

  it("re-running the SAME broadcast id adds nothing, so a half-finished fan-out is resumable", async () => {
    await seedCustomer("u1");
    const first = await sendBroadcast({ ...DRAFT, filter: {} }, ACTOR);

    const again = await queueEmail({
      dedupeKey: `broadcast:${first.broadcastId}:u1`,
      to: "u1@example.com",
      subject: DRAFT.subject,
      html: "<p>x</p>",
      category: BROADCAST_CATEGORY,
    });
    expect(again).toEqual({ queued: false, duplicate: true });
    expect(await outboxRows()).toHaveLength(1);
  });

  it("a second broadcast of the same text is a DIFFERENT campaign and does mail again", async () => {
    await seedCustomer("u1");
    await sendBroadcast({ ...DRAFT, filter: {} }, ACTOR);
    await sendBroadcast({ ...DRAFT, filter: {} }, ACTOR);
    expect(await outboxRows()).toHaveLength(2);
  });
});

describe("the audience only contains people an announcement may reach", () => {
  it("excludes a customer who opted out", async () => {
    await seedCustomer("keep");
    await seedCustomer("gone", { optedOut: true });

    const result = await sendBroadcast({ ...DRAFT, filter: {} }, ACTOR);
    expect((await outboxRows()).map((r) => r.user_id)).toEqual(["keep"]);
    expect(result.skippedCount).toBe(1);
  });

  it("excludes a PER-CATEGORY opt-out, which this path used to ignore entirely", async () => {
    await seedCustomer("subscribed");
    await seedCustomer("opted-out-of-promos");
    await client.query(
      `INSERT INTO email_preferences (user_id, category, subscribed) VALUES ($1, 'promotions', false)`,
      ["opted-out-of-promos"],
    );

    const result = await sendBroadcast({ ...DRAFT, filter: {} }, ACTOR);
    expect((await outboxRows()).map((r) => r.user_id)).toEqual(["subscribed"]);
    expect(result.skippedCount).toBe(1);
  });

  it("treats NO PREFERENCE ROW as subscribed, which is the whole invariant", async () => {
    await seedCustomer("never-touched-settings");
    await seedCustomer("explicitly-subscribed");
    await client.query(
      `INSERT INTO email_preferences (user_id, category, subscribed) VALUES ($1, 'newsletter', true)`,
      ["explicitly-subscribed"],
    );

    await sendBroadcast({ ...DRAFT, filter: {} }, ACTOR);
    expect((await outboxRows()).map((r) => r.user_id).sort()).toEqual([
      "explicitly-subscribed",
      "never-touched-settings",
    ]);
  });

  it("excludes a SUPPRESSED address, which this path also ignored", async () => {
    await seedCustomer("deliverable");
    await seedCustomer("bounced");
    await client.query(`INSERT INTO email_suppressions (email, reason) VALUES ($1, 'bounce')`, [
      "bounced@example.com",
    ]);

    const result = await sendBroadcast({ ...DRAFT, filter: {} }, ACTOR);
    expect((await outboxRows()).map((r) => r.user_id)).toEqual(["deliverable"]);
    expect(result.skippedCount).toBe(1);
  });

  it("honours a per-category opt-out on the EXPLICIT recipient list too", async () => {
    await seedCustomer("willing");
    await seedCustomer("refused");
    await client.query(
      `INSERT INTO email_preferences (user_id, category, subscribed) VALUES ($1, 'tips', false)`,
      ["refused"],
    );

    await sendBroadcast({ ...DRAFT, filter: { userIds: ["willing", "refused"] } }, ACTOR);
    expect((await outboxRows()).map((r) => r.user_id)).toEqual(["willing"]);
  });

  it("excludes an UNVERIFIED address", async () => {
    await seedCustomer("keep");
    await seedCustomer("unverified", { verified: false });
    await sendBroadcast({ ...DRAFT, filter: {} }, ACTOR);
    expect((await outboxRows()).map((r) => r.user_id)).toEqual(["keep"]);
  });

  it.each([
    ["null", null],
    ["blank", "   "],
  ])("excludes a %s email address", async (_label, email) => {
    await seedCustomer("keep");
    await seedCustomer("noaddress", { email: email as string | null });
    await sendBroadcast({ ...DRAFT, filter: {} }, ACTOR);
    expect((await outboxRows()).map((r) => r.user_id)).toEqual(["keep"]);
  });

  it("HONOURS AN OPT-OUT EVEN FOR AN EXPLICIT RECIPIENT LIST", async () => {
    await seedCustomer("willing");
    await seedCustomer("refused", { optedOut: true });

    await sendBroadcast({ ...DRAFT, filter: { userIds: ["willing", "refused"] } }, ACTOR);
    expect((await outboxRows()).map((r) => r.user_id)).toEqual(["willing"]);
  });

  it("applies the KYC filter as well as the mailability rule", async () => {
    await seedCustomer("t1", { kycTier: 1 });
    await seedCustomer("t3", { kycTier: 3 });
    await seedCustomer("t3-out", { kycTier: 3, optedOut: true });

    await sendBroadcast({ ...DRAFT, filter: { kycTiers: [3] } }, ACTOR);
    expect((await outboxRows()).map((r) => r.user_id)).toEqual(["t3"]);
  });
});

describe("the preview and the send agree", () => {
  it("previews exactly the number it will queue", async () => {
    for (let i = 0; i < 7; i++) await seedCustomer(`ok${i}`);
    await seedCustomer("out", { optedOut: true });
    await seedCustomer("unverified", { verified: false });

    const preview = await previewBroadcast({ ...DRAFT, filter: {} });
    const sent = await sendBroadcast({ ...DRAFT, filter: {} }, ACTOR);

    expect(preview.recipientCount).toBe(7);
    expect(sent.queuedCount).toBe(7);
    expect(preview.recipientCount).toBe(sent.recipientCount);
  });

  it("reports the skipped count SEPARATELY rather than folding it into the total", async () => {
    await seedCustomer("ok");
    await seedCustomer("out1", { optedOut: true });
    await seedCustomer("out2", { optedOut: true });

    const preview = await previewBroadcast({ ...DRAFT, filter: {} });
    expect(preview.recipientCount).toBe(1);
    expect(preview.skippedCount).toBe(2);
  });

  it("records both numbers on the archive row", async () => {
    await seedCustomer("ok");
    await seedCustomer("out", { optedOut: true });
    await sendBroadcast({ ...DRAFT, filter: {} }, ACTOR);

    const [row] = (
      await client.query<{
        recipient_count: number;
        queued_count: number;
        skipped_opt_out_count: number;
        audience_description: string;
        created_by_email: string;
        status: string;
      }>(`SELECT recipient_count, queued_count, skipped_opt_out_count, audience_description,
                 created_by_email, status FROM email_broadcasts`)
    ).rows;

    expect(row?.recipient_count).toBe(1);
    expect(row?.queued_count).toBe(1);
    expect(row?.skipped_opt_out_count).toBe(1);
    expect(row?.audience_description).toBe("All customers");
    expect(row?.created_by_email).toBe(ACTOR.email);
    expect(row?.status).toBe("queued");
  });

  it("writes the archive row even when the audience turns out to be empty", async () => {
    const result = await sendBroadcast({ ...DRAFT, filter: {} }, ACTOR);
    expect(result.recipientCount).toBe(0);
    expect(
      (await client.query(`SELECT id FROM email_broadcasts`)).rows,
    ).toHaveLength(1);
    expect(await outboxRows()).toHaveLength(0);
  });
});

describe("opt-out and opt-in", () => {
  it("keeps the FIRST opt-out timestamp when asked twice", async () => {
    await seedCustomer("u1");
    const first = await optOutOfBroadcasts("u1");
    expect(first.changed).toBe(true);
    const at = (await broadcastOptOutState("u1")).since;

    const second = await optOutOfBroadcasts("u1");
    expect(second.changed).toBe(false);
    expect((await broadcastOptOutState("u1")).since?.getTime()).toBe(at?.getTime());
  });

  it("round-trips back to receiving announcements", async () => {
    await seedCustomer("u1");
    await optOutOfBroadcasts("u1");
    expect((await broadcastOptOutState("u1")).optedOut).toBe(true);

    expect((await optInToBroadcasts("u1")).changed).toBe(true);
    expect((await broadcastOptOutState("u1")).optedOut).toBe(false);

    await sendBroadcast({ ...DRAFT, filter: {} }, ACTOR);
    expect(await outboxRows()).toHaveLength(1);
  });
});

describe("the composer cannot inject markup or a link", () => {
  it("escapes HTML, so a typed anchor renders as text", () => {
    const html = broadcastBodyToHtml('<a href="https://evil.example/verify">Verify your account</a>');
    expect(html).not.toContain("<a href");
    expect(html).toContain("&lt;a href=");
  });

  it("renders a typed URL as visible text rather than a link", () => {
    const html = broadcastBodyToHtml("Read more at https://pulsepay.com.ng/cards");
    expect(html).toContain("https://pulsepay.com.ng/cards");
    expect(html).not.toContain('href="https://pulsepay.com.ng/cards"');
  });

  it("escapes a script tag", () => {
    expect(broadcastBodyToHtml("<script>alert(1)</script>")).not.toContain("<script>");
  });

  it("turns blank lines into paragraphs and single newlines into breaks", () => {
    const html = broadcastBodyToHtml("One\nstill one\n\nTwo");
    expect(html).toContain("One<br>still one");
    expect((html.match(/<p /g) ?? []).length).toBe(2);
  });
});

describe("validateBroadcast", () => {
  it("refuses a subject containing a line break", () => {
    expect(validateBroadcast({ subject: "Hi\nBcc: x@y.z", bodyText: "b", filter: {} })).toMatch(/line breaks/);
  });

  it.each([
    ["an empty subject", { subject: "  ", bodyText: "body", filter: {} }],
    ["an empty body", { subject: "Subject", bodyText: "   ", filter: {} }],
  ])("refuses %s", (_label, draft) => {
    expect(validateBroadcast(draft as any)).not.toBeNull();
  });

  it("accepts a body that is only markup, because escaping makes it visible text", () => {
    expect(validateBroadcast({ subject: "Subject", bodyText: "<>", filter: {} })).toBeNull();
  });

  it("passes a sound draft", () => {
    expect(validateBroadcast({ subject: "Subject", bodyText: "Hello there.", filter: {} })).toBeNull();
  });

  it("forwards audience validation, so an inverted balance range is refused here too", () => {
    expect(
      validateBroadcast({ subject: "S", bodyText: "B", filter: { minBalance: 500, maxBalance: 100 } }),
    ).toMatch(/inverted/);
  });
});

describe("List-Unsubscribe is added to broadcasts and to nothing else", () => {
  const WORKER = readFileSync(join(import.meta.dirname, "..", "worker.ts"), "utf8");
  const EMAIL_TS = readFileSync(join(import.meta.dirname, "..", "..", "email.ts"), "utf8");
  const FOOTER_SOURCE = readFileSync(join(import.meta.dirname, "..", "components.ts"), "utf8");

  it("keys the header on the broadcast category rather than on a stored column", () => {
    expect(WORKER).toMatch(/row\.category === BROADCAST_CATEGORY/);
    expect(WORKER).toContain('"List-Unsubscribe"');
  });

  it("offers RFC 8058 one-click AND keeps the mailto beside it", () => {
    expect(WORKER, "the mailto form must still be built").toMatch(
      /const mailto = `<mailto:\$\{unsubscribeAddress\(\)\}\?subject=Unsubscribe>`/,
    );
    const combined = WORKER.match(/"List-Unsubscribe":\s*`([^`]*)`/)?.[1] ?? "";
    expect(combined, "the URL comes first — clients take the first form they support").toBe(
      "<${url}>, ${mailto}",
    );
    expect(WORKER).toContain('"List-Unsubscribe-Post": "List-Unsubscribe=One-Click"');
  });

  it("degrades to the mailto rather than emitting a link it cannot sign", () => {
    expect(WORKER).toMatch(/if \(!url\) return \{ "List-Unsubscribe": mailto \};/);
    expect(WORKER).toMatch(/row\.userId \? broadcastUnsubscribeUrl\(row\.userId\) : null/);
  });

  it("is inside a conditional, so it cannot reach a debit alert", () => {
    const at = WORKER.indexOf('"List-Unsubscribe"');
    expect(at).toBeGreaterThan(0);
    const before = WORKER.slice(Math.max(0, at - 400), at);
    expect(before).toContain("BROADCAST_CATEGORY");
    expect(WORKER).not.toMatch(/headers:\s*\{\s*"List-Unsubscribe"[^}]*\},?\s*\n\s*\}\);/);
  });

  it("puts a visible unsubscribe route in the broadcast template and only there", () => {
    const raw = EMAIL_TS.slice(EMAIL_TS.indexOf("export function broadcastEmailHtml"));
    const template = raw.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");
    expect(template).toContain("mailto:${unsubscribeAddress}?subject=Unsubscribe");
    expect(template).toMatch(
      /emailWrapper\([\s\S]*mailto:\$\{unsubscribeAddress\}\?subject=Unsubscribe`,\s*\);/,
    );
    expect(template, "the instruction paragraph must not return").not.toMatch(
      /To stop receiving\s+announcements/,
    );
    expect(FOOTER_SOURCE).toMatch(/announcements/i);
  });

  it("keeps the unsubscribe OUT of transactional mail, asserted on rendered output", async () => {
    const { debitAlertEmailHtml, broadcastEmailHtml } = await import("../../email.js");
    const transactional = debitAlertEmailHtml({
      firstName: "Ada",
      amount: 5_000,
      description: "Transfer",
      newBalance: 12_000,
    });
    expect(transactional).not.toMatch(/unsubscribe/i);
    expect(transactional).toContain("mailto:support@pulsepay.com.ng");

    const broadcast = broadcastEmailHtml({
      heading: "An update",
      bodyText: "Something worth announcing.",
      unsubscribeAddress: "unsubscribe@pulsepay.com.ng",
    });
    expect(broadcast).toMatch(/unsubscribe/i);
  });

  it("tells the customer what an opt-out does NOT switch off", () => {
    expect(FOOTER_SOURCE).toMatch(/Alerts about your account and your money continue/);
  });
});
