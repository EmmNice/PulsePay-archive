/**
 * Admin email broadcasts: who gets them, who does not, and what they do to the outbox.
 * ─────────────────────────────────────────────────────────────────────────────
 * Three properties matter more than the rest, and each one fails silently if it is wrong:
 *
 *   1. A BROADCAST MUST NOT DELAY A DEBIT ALERT. The outbox is one FIFO queue ordered by
 *      `next_attempt_at ASC` and drained 100 rows every 30 seconds. Enqueue 8,000 rows for `now`
 *      and every transactional email for the next forty minutes queues behind them. Nothing about
 *      that looks broken — the broadcast succeeds, the alerts arrive, just late — which is exactly
 *      how the `financialLimiter` starvation in HANDOVER.md presented.
 *
 *   2. AN OPT-OUT MUST HOLD ON EVERY PATH. An explicit recipient list is the one that gets missed,
 *      because it is the branch that skips the filter query entirely.
 *
 *   3. THE PREVIEW COUNT MUST EQUAL THE SEND COUNT. An operator reports the previewed number to
 *      somebody. If the send silently mails fewer, the report was wrong and nobody finds out.
 *
 * PGlite, because all three are properties of SQL — an ORDER BY, a WHERE clause, and two queries
 * agreeing — and a mock would assert the shape of a query object instead of its result.
 */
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
  /*
   * Literal DDL, mirroring the other .db suites: a divergence between a migration and the model
   * then fails HERE rather than in production. `broadcast_opt_out_at` and `is_verified` are the two
   * columns the audience query turns on, so they are the reason this table is here at all.
   */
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

/** A mailable customer: verified, with an address, not opted out. */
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

// ── 1. The outbox is shared, and a broadcast may not monopolise it ───────────

describe("a broadcast is paced so it cannot starve transactional mail", () => {
  it("staggers next_attempt_at across batches instead of queueing everything for now", async () => {
    for (let i = 0; i < BROADCAST_BATCH_SIZE * 2 + 5; i++) await seedCustomer(`u${i}`);

    await sendBroadcast({ ...DRAFT, filter: {} }, ACTOR);

    const rows = await outboxRows();
    const times = [...new Set(rows.map((r) => new Date(r.next_attempt_at).getTime()))].sort();

    // Three batches → three distinct send times, one interval apart.
    expect(times).toHaveLength(3);
    expect(times[1]! - times[0]!).toBe(BROADCAST_BATCH_INTERVAL_MS);
    expect(times[2]! - times[1]!).toBe(BROADCAST_BATCH_INTERVAL_MS);
  });

  it("puts no more than one batch in the first tick", async () => {
    /*
     * The drain takes 100 rows per tick. A batch of 50 leaves half of every tick for transactional
     * mail, which is the whole point — a broadcast in flight slows other email down rather than
     * stopping it. If somebody raises the batch size to the drain size this fails.
     */
    for (let i = 0; i < 300; i++) await seedCustomer(`u${i}`);

    await sendBroadcast({ ...DRAFT, filter: {} }, ACTOR);

    const rows = await outboxRows();
    const earliest = Math.min(...rows.map((r) => new Date(r.next_attempt_at).getTime()));
    const inFirstTick = rows.filter((r) => new Date(r.next_attempt_at).getTime() === earliest);
    expect(inFirstTick.length).toBeLessThanOrEqual(BROADCAST_BATCH_SIZE);
    expect(BROADCAST_BATCH_SIZE).toBeLessThan(100);
  });

  it("leaves a transactional email queued later still sorting FIRST", async () => {
    /*
     * The property that actually protects the customer, asserted the way the worker sees it: the
     * claim is `ORDER BY next_attempt_at ASC`. A debit alert queued a second AFTER a 200-recipient
     * broadcast must still be the next thing sent.
     */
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

// ── 2. Exactly once, and resumable ───────────────────────────────────────────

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

    // Queueing the same keys again is what a resumed fan-out does.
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
    // The opposite failure: a dedupe key derived from the content would make a deliberate resend
    // silently do nothing.
    await seedCustomer("u1");
    await sendBroadcast({ ...DRAFT, filter: {} }, ACTOR);
    await sendBroadcast({ ...DRAFT, filter: {} }, ACTOR);
    expect(await outboxRows()).toHaveLength(2);
  });
});

// ── 3. Who is excluded, and on every path ────────────────────────────────────

describe("the audience only contains people an announcement may reach", () => {
  it("excludes a customer who opted out", async () => {
    await seedCustomer("keep");
    await seedCustomer("gone", { optedOut: true });

    const result = await sendBroadcast({ ...DRAFT, filter: {} }, ACTOR);
    expect((await outboxRows()).map((r) => r.user_id)).toEqual(["keep"]);
    expect(result.skippedCount).toBe(1);
  });

  it("excludes a PER-CATEGORY opt-out, which this path used to ignore entirely", async () => {
    /*
     * ── THE GAP THIS CLOSES ─────────────────────────────────────────────────────
     *
     * The legacy broadcaster honoured only `users.broadcast_opt_out_at`, the old global switch. The
     * per-category `email_preferences` table, its CHECK constraint, the customer-facing
     * `GET/POST /api/email-preferences/categories` routes and `setEmailPreference` all existed and
     * worked — the newer CAMPAIGN pipeline consults them at fan-out and again at delivery. This path
     * consulted none of it.
     *
     * So a customer who switched off `promotions` through the API kept receiving every legacy
     * broadcast. From their side that is indistinguishable from PulsePay ignoring their request, and
     * the next step is the spam button — which suppresses the address and damages the sending domain
     * for everybody else.
     */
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
    /*
     * The other half, and the one a plain JOIN would break. The governing rule is **no row means
     * subscribed** — a row exists only because a customer decided something — so the predicate has to
     * be a `NOT EXISTS` anti-join. Written as a `LEFT JOIN ... WHERE subscribed = false` it would look
     * equivalent and would mail only the handful of people who have ever opened a settings screen.
     *
     * A row saying `subscribed = true` must also not exclude anybody.
     */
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
    /*
     * `suppressionFor` had exactly ONE non-test caller in the whole codebase, on the campaign path. A
     * hard bounce or a spam complaint therefore stopped campaign mail and nothing else.
     *
     * The schema's own docblock states the rule: suppression outranks consent, including for required
     * categories, because continuing to mail a dead address is what gets the sending domain throttled
     * — which then delays the OTPs and debit alerts that matter far more than an announcement.
     *
     * Suppression is keyed on the ADDRESS rather than the user id, deliberately, so the predicate
     * matches on `lower(trim(email))` — exactly the form `normaliseEmail` writes.
     */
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
    /*
     * The branch that gets missed, for the new predicates as well as the old one. `resolveAudience`
     * short-circuits on `userIds`, and an admin pasting a clipboard of ids is not consent. The
     * predicates live in the shared `mailable` array precisely so both branches get them.
     */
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
    /*
     * An address nobody has proved they control is a likely bounce, and bouncing a bulk send is how
     * a sending domain earns a reputation problem that then delays OTPs and debit alerts.
     */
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
    /*
     * The branch that gets missed. `resolveAudience` short-circuits on `userIds` and returns them
     * without touching the database, which is correct for push — but an admin pasting ids is not
     * consent, and the ids came from a clipboard, not from a query that knows who opted out.
     */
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

// ── 4. The preview tells the truth ───────────────────────────────────────────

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
    /*
     * A filter matching 4,000 that can mail 90 is almost always a mistake in the filter, and it is
     * invisible if one number is shown.
     */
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
    // `queued`, not `sent` — the provider has accepted nothing yet.
    expect(row?.status).toBe("queued");
  });

  it("writes the archive row even when the audience turns out to be empty", async () => {
    // The attempt is a fact worth keeping: "why did nobody get it" is answered by the row.
    const result = await sendBroadcast({ ...DRAFT, filter: {} }, ACTOR);
    expect(result.recipientCount).toBe(0);
    expect(
      (await client.query(`SELECT id FROM email_broadcasts`)).rows,
    ).toHaveLength(1);
    expect(await outboxRows()).toHaveLength(0);
  });
});

// ── 5. The opt-out itself ────────────────────────────────────────────────────

describe("opt-out and opt-in", () => {
  it("keeps the FIRST opt-out timestamp when asked twice", async () => {
    /*
     * The date is the evidence. "I unsubscribed in March and got one in April" is answered by
     * comparing it against the broadcast's date, and a timestamp that refreshed on every request
     * would destroy exactly the fact being asked about.
     */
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

// ── 6. What an administrator may put in a customer's inbox ───────────────────

describe("the composer cannot inject markup or a link", () => {
  it("escapes HTML, so a typed anchor renders as text", () => {
    /*
     * THE RUNTIME HALF OF THE EMAIL LINK POLICY. That policy is enforced only by a test that reads
     * `email.ts` as text, and a source scan cannot see runtime input. Without escaping, an admin
     * could put a phishing-shaped anchor into a message to every customer and the policy test would
     * still pass.
     */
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
    // Header injection in every mail system ever written.
    expect(validateBroadcast({ subject: "Hi\nBcc: x@y.z", bodyText: "b", filter: {} })).toMatch(/line breaks/);
  });

  it.each([
    ["an empty subject", { subject: "  ", bodyText: "body", filter: {} }],
    ["an empty body", { subject: "Subject", bodyText: "   ", filter: {} }],
  ])("refuses %s", (_label, draft) => {
    expect(validateBroadcast(draft as any)).not.toBeNull();
  });

  it("accepts a body that is only markup, because escaping makes it visible text", () => {
    /*
     * Not a refusal. `<>` renders as `&lt;&gt;` — odd-looking, but it is text the admin typed and
     * the preview shows it exactly as the customer will see it. An earlier draft of
     * `validateBroadcast` refused this via an unreachable check; see the note there.
     */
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


// ── 7. The unsubscribe promise, kept in both directions ──────────────────────

describe("List-Unsubscribe is added to broadcasts and to nothing else", () => {
  const WORKER = readFileSync(join(import.meta.dirname, "..", "worker.ts"), "utf8");
  const EMAIL_TS = readFileSync(join(import.meta.dirname, "..", "..", "email.ts"), "utf8");
  /** The shared footer, which is where the visible unsubscribe copy lives now. */
  const FOOTER_SOURCE = readFileSync(join(import.meta.dirname, "..", "components.ts"), "utf8");

  it("keys the header on the broadcast category rather than on a stored column", () => {
    /*
     * Derived, not stored. It is a property of the KIND of mail, so a per-row column could carry a
     * stale unsubscribe address, and — worse — could be set on a transactional row.
     */
    expect(WORKER).toMatch(/row\.category === BROADCAST_CATEGORY/);
    expect(WORKER).toContain('"List-Unsubscribe"');
  });

  it("offers RFC 8058 one-click AND keeps the mailto beside it", () => {
    /*
     * ── THIS ASSERTED mailto-ONLY, AND THAT WAS OVERRULED ───────────────────────
     *
     * It read "uses a mailto, never a URL", refusing the hosted one-click form for the reason
     * `emailLinkPolicy` refuses every other product link: a customer trained to click "unsubscribe"
     * in a PulsePay email is trained to click a forged one.
     *
     * The owner asked for a standalone link twice. The reasoning does not survive contact with THIS
     * header, on two grounds:
     *
     *   1. `List-Unsubscribe` is consumed by the mail CLIENT — it becomes Gmail's own Unsubscribe
     *      chip — so it teaches no habit about links in message bodies at all.
     *   2. Gmail and Yahoo honour `List-Unsubscribe-Post` only with an https endpoint, and both now
     *      expect bulk senders to provide working one-click. A mailto-only header is a deliverability
     *      liability on a sending reputation shared with password resets and debit alerts — the exact
     *      quota the owner has already been burned by.
     *
     * The mailto stays alongside, as RFC 8058 intends, so a client with no one-click support still
     * has a route and the two describe the same opt-out.
     */
    /*
     * The header is composed from two locals now, so the assertion follows the composition rather
     * than grepping one template for both forms — the previous version matched a single literal and
     * would pass on a header that had lost the mailto entirely.
     */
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
    /*
     * No signing key means no token. An unsubscribe URL that 404s is worse than a slower mailto, and
     * a header pointing at a broken endpoint is what actually costs sender reputation.
     */
    expect(WORKER).toMatch(/if \(!url\) return \{ "List-Unsubscribe": mailto \};/);
    expect(WORKER).toMatch(/row\.userId \? broadcastUnsubscribeUrl\(row\.userId\) : null/);
  });

  it("is inside a conditional, so it cannot reach a debit alert", () => {
    /*
     * The failure this guards: a `List-Unsubscribe` on a debit alert invites a mail client to offer
     * "block these messages" on the notice that a customer's money moved, and some clients act on
     * it without asking. `users.broadcastOptOutAt` silences announcements only, and this header has
     * to match that promise exactly.
     */
    const at = WORKER.indexOf('"List-Unsubscribe"');
    expect(at).toBeGreaterThan(0);
    const before = WORKER.slice(Math.max(0, at - 400), at);
    expect(before).toContain("BROADCAST_CATEGORY");
    // And no unconditional headers block anywhere in the send call.
    expect(WORKER).not.toMatch(/headers:\s*\{\s*"List-Unsubscribe"[^}]*\},?\s*\n\s*\}\);/);
  });

  it("puts a visible unsubscribe route in the broadcast template and only there", () => {
    /*
     * The header is invisible to a customer whose client does not surface it, so the message carries
     * the same route visibly. Only the broadcast asks for one: a transactional email has nothing to
     * unsubscribe from, and offering it on a receipt would imply a customer can switch off the notice
     * that their money moved.
     *
     * ── THE ROUTE MOVED FROM THE BODY INTO THE SHARED FOOTER ─────────────────────
     *
     * This template used to draw its own paragraph above the footer: "To stop receiving
     * announcements, email support@pulsepay.com.ng with the subject 'Unsubscribe'." The footer
     * underneath then said "Questions? Email support@pulsepay.com.ng." — the same address twice,
     * three sentences apart, which on a two-line announcement was most of the message.
     *
     * So the template now PASSES the mailto to `emailWrapper` and the footer renders a three-word
     * link in its legal part. The rule is unchanged and is still enforceable the same way: the footer
     * grows an unsubscribe only when a caller supplies one, and this is the only caller that does.
     * `?subject=Unsubscribe` is preserved because the receiving inbox filters on it.
     */
    /*
     * Comments stripped before the negative assertion. The first version of this test checked the
     * raw slice for the removed instruction and FAILED — on the prose two paragraphs above, which
     * quotes the sentence it is asserting the absence of. A rule that cannot be written down without
     * breaking itself is a rule somebody deletes; `pinPromptsAreIdentical.test.ts` hit the identical
     * trap and records it.
     */
    const raw = EMAIL_TS.slice(EMAIL_TS.indexOf("export function broadcastEmailHtml"));
    const template = raw.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");
    expect(template).toContain("mailto:${unsubscribeAddress}?subject=Unsubscribe");
    // Passed to the wrapper, not drawn inline — otherwise the duplication comes straight back.
    expect(template).toMatch(
      /emailWrapper\([\s\S]*mailto:\$\{unsubscribeAddress\}\?subject=Unsubscribe`,\s*\);/,
    );
    expect(template, "the instruction paragraph must not return").not.toMatch(
      /To stop receiving\s+announcements/,
    );
    expect(FOOTER_SOURCE).toMatch(/announcements/i);
  });

  it("keeps the unsubscribe OUT of transactional mail, asserted on rendered output", async () => {
    /*
     * Imported inside the test, and lazily, because this suite's other cases read `email.ts` as TEXT
     * and never loaded the module. Pulling it in at the top would drag the transport and its database
     * handle into a file that mocks neither.
     */
    const { debitAlertEmailHtml, broadcastEmailHtml } = await import("../../email.js");
    /*
     * ── WAS A SOURCE GREP OF `emailWrapper`'s BODY; NOW A RENDER ────────────────
     *
     * The old form sliced the `emailWrapper` function out of `email.ts` and asserted the slice did
     * not contain "Unsubscribe". That worked while the footer's markup was inline in that function.
     * The shared footer now lives in `email/components.ts` and takes an OPTIONAL `unsubscribeMailto`,
     * so the property under test is no longer "this function body has no such string" — it is
     * "transactional mail renders without one, and broadcasts render with one".
     *
     * Asserting it on the rendered HTML is strictly better anyway: it survives the footer moving
     * again, and it tests the thing that reaches the customer rather than the shape of the source.
     *
     * The rule itself is unchanged and is the reason this test exists: a receipt has nothing to
     * unsubscribe FROM, and offering the control on one implies a customer can switch off the notice
     * that their money moved. Some clients act on a `List-Unsubscribe` without asking.
     */
    const transactional = debitAlertEmailHtml({
      firstName: "Ada",
      amount: 5_000,
      description: "Transfer",
      newBalance: 12_000,
    });
    expect(transactional).not.toMatch(/unsubscribe/i);
    // Guards the render: the shared footer really is present in what was just checked.
    expect(transactional).toContain("mailto:support@pulsepay.com.ng");

    const broadcast = broadcastEmailHtml({
      heading: "An update",
      bodyText: "Something worth announcing.",
      unsubscribeAddress: "unsubscribe@pulsepay.com.ng",
    });
    expect(broadcast).toMatch(/unsubscribe/i);
  });

  it("tells the customer what an opt-out does NOT switch off", () => {
    /*
     * The one thing customers misunderstand about unsubscribing from a bank, and the reason it must
     * be said: `users.broadcastOptOutAt` does not touch account or money alerts, so a customer who
     * believes otherwise is a customer who unsubscribes from their own debit alerts.
     *
     * Read from the shared footer now rather than from the broadcast template — the sentence moved
     * there when the template's inline unsubscribe paragraph was removed for duplicating the footer's
     * support line. The tense tightened with the move ("continue", not "will continue"), so the
     * assertion is on the promise rather than on the exact clause.
     */
    expect(FOOTER_SOURCE).toMatch(/Alerts about your account and your money continue/);
  });
});
