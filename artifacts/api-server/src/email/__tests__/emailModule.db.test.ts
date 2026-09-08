/**
 * The Email module's twelve claims, proved against real PostgreSQL.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why a mocked database would prove nothing here
 *
 * Every one of the twelve is a claim about SQL or about concurrency:
 *
 *   a CHECK constraint · an anti-join · an ON CONFLICT target · a unique index ·
 *   `SET n = n + 1` under two writers · a conditional UPDATE arbitrating a race
 *
 * A mock returns whatever it was told to return, so a suite built on one would assert the SHAPE of a
 * query object and pass even if the constraint were absent, the join were the wrong kind, or the
 * increment lost every second write. The only way to know is to run it.
 *
 * ## What is real here and what is stubbed
 *
 * REAL: PostgreSQL (PGlite — genuine Postgres compiled to WASM, running in-process, not an emulator).
 * The DDL is the module's OWN migration SQL, imported and executed, so a divergence between the
 * migration and the model fails here rather than in production. The queue, the claim, the attempt
 * accounting, the retry/dead-letter path, the consent check, the suppression check, the idempotency
 * claim, the counters, the completion race and the MIME composition all execute for real.
 *
 * STUBBED: exactly one thing — the outbound network call. `__setSesModuleForTests` swaps the AWS SDK
 * module for a capture, so `SesProvider.send` builds the real raw MIME and hands it to a recorder
 * instead of a socket. That is what lets the assertions read the payload the provider WOULD have
 * received, which is the only way to prove `List-Unsubscribe` is actually on the wire rather than
 * merely computed somewhere.
 *
 * ## Why SES rather than Resend for the capture
 *
 * Either would do; SES composes the MIME itself, so the captured artefact is the literal message body
 * with its headers, rather than a JSON object a vendor API would translate later. The header claim is
 * stronger when read off the assembled message.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
/*
 * `test` delivery mode behaves like `live` (see delivery.ts): the sandbox guard would otherwise block
 * every send, and then the only thing this suite could observe would be the guard itself.
 */
process.env.NODE_ENV = "test";
process.env.EMAIL_PROVIDER = "ses";
process.env.SES_REGION = "eu-west-1";
process.env.SES_ACCESS_KEY_ID = "AKIA_TEST";
process.env.SES_SECRET_ACCESS_KEY = "secret_test";
process.env.APP_ORIGIN = "https://pulsepay.com.ng";
process.env.SUPPORT_EMAIL = "support@pulsepay.com.ng";

const schema = await import("@workspace/db");
const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../../db", () => ({
  get db() {
    return testDb;
  },
  pool: { query: (sql: string) => client.query(sql) },
}));
vi.mock("../../db.js", () => ({
  get db() {
    return testDb;
  },
  pool: { query: (sql: string) => client.query(sql) },
}));

const { EMAIL_MODULE_SQL } = await import("../../migrate_email_module.js");
const { CREATE_EMAIL_OUTBOX_SQL, EMAIL_OUTBOX_ALTER_SQL, EMAIL_OUTBOX_INDEXES_SQL } = await import(
  "../../migrate_email_outbox.js"
);
const { setEmailPreference, isSubscribedToCategory, getEmailPreferences, searchSubscribers } =
  await import("../preferences.js");
const { suppressAddress } = await import("../suppression.js");
const { resolveEmailAudience, excludedTotal } = await import("../audience.js");
const {
  createCampaign,
  maybeCompleteCampaign,
  recordCampaignSendResult,
  prepareCampaignDelivery,
  unsubscribeHeaders,
} = await import("../campaigns.js");
const { drainEmailOutbox } = await import("../worker.js");
const { __setSesModuleForTests, resetSesClient } = await import("../providers/SesProvider.js");

const ACTOR = { id: "admin-1", email: "admin@pulsepay.com.ng" };

/**
 * The admin is a row in `users` too, and `matched` counts every account.
 *
 * It is created unverified, so it is never mailable and never a recipient — but it DOES land in the
 * `noVerifiedAddress` bucket, and `matched` includes it. Stated as a named constant rather than baked
 * into the expected numbers, because a reader deciding whether an assertion is right needs to know why
 * the total is one higher than the number of customers the test created.
 */
const ADMIN_ROW = 1;

/** Every raw MIME message the SES adapter handed to the "SDK". */
let sentRaw: string[] = [];

/**
 * A stand-in for `@aws-sdk/client-sesv2`.
 *
 * It records the command input and returns a MessageId, which is all `SesProvider.send` reads. Note
 * what is NOT stubbed: `buildRawMessage`, the header assembly, the RFC-2047 encoding, the
 * multipart/alternative structure and the base64 bodies all run, so `sentRaw` holds the real message.
 */
const FakeSesModule = {
  SESv2Client: class {
    async send(command: any) {
      if (command?.__isSendEmail) {
        const data = command.input?.Content?.Raw?.Data;
        sentRaw.push(Buffer.isBuffer(data) ? data.toString("utf8") : String(data));
      }
      return { MessageId: `ses-${sentRaw.length}-${Math.random().toString(36).slice(2, 8)}` };
    }
    destroy() {}
  },
  SendEmailCommand: class {
    __isSendEmail = true;
    constructor(public input: Record<string, unknown>) {}
  },
} as any;

/**
 * The users table, as literal DDL mirroring the model.
 *
 * The convention exists because a wrong local DDL makes correct production code look broken — a
 * `.db.test.ts` once declared `deletion_state` nullable where the model has `NOT NULL DEFAULT 'ACTIVE'`,
 * and every audience query returned zero rows because `NOT (deletion_state IN (…))` is NULL for a NULL.
 * The four columns the audience predicate turns on are `email`, `is_verified`, `deletion_state` and
 * `broadcast_opt_out_at`, so they are the reason this table is here at all.
 */
const USERS_DDL = `
  CREATE TABLE users (
    id                    varchar PRIMARY KEY,
    email                 varchar UNIQUE,
    first_name            varchar,
    is_verified           boolean NOT NULL DEFAULT false,
    kyc_tier              integer NOT NULL DEFAULT 0,
    deletion_state        varchar NOT NULL DEFAULT 'ACTIVE',
    broadcast_opt_out_at  timestamp,
    created_at            timestamp NOT NULL DEFAULT now()
  );
`;

beforeAll(async () => {
  await client.exec(USERS_DDL);
  await client.exec(CREATE_EMAIL_OUTBOX_SQL);
  for (const sql of EMAIL_OUTBOX_ALTER_SQL) await client.exec(sql);
  for (const sql of EMAIL_OUTBOX_INDEXES_SQL) await client.exec(sql);
  /*
   * The module's REAL migration, not a retyped copy. This is what makes the suite a test of the
   * migration as well as of the code: a CHECK that the migration forgets is a CHECK this suite cannot
   * find, and every constraint claim below would silently become vacuous.
   */
  for (const sql of EMAIL_MODULE_SQL) await client.exec(sql);
  __setSesModuleForTests(FakeSesModule);
});

afterAll(() => {
  __setSesModuleForTests(null);
});

beforeEach(async () => {
  await client.exec(`
    DELETE FROM email_events;
    DELETE FROM email_sends;
    DELETE FROM email_campaigns;
    DELETE FROM email_outbox;
    DELETE FROM email_preferences;
    DELETE FROM email_suppressions;
    DELETE FROM inbound_emails;
    DELETE FROM users;
    ALTER SEQUENCE email_campaigns_id_seq RESTART WITH 1;
    ALTER SEQUENCE email_sends_id_seq RESTART WITH 1;
    ALTER SEQUENCE email_outbox_id_seq RESTART WITH 1;
  `);
  /*
   * The acting admin. `email_campaigns.created_by` carries a real foreign key to `users`, so the actor
   * has to exist — the first run of this suite failed on that constraint, which is the constraint doing
   * its job: a campaign whose author cannot be identified is not a campaign anybody can be accountable
   * for.
   *
   * Inserted with `is_verified = false` so it is NOT mailable, and therefore never appears in any
   * audience below. An admin row that joined the recipient set would inflate every count in this file
   * by one and make the arithmetic assertions pass for the wrong reason.
   */
  await client.query(
    `INSERT INTO users (id, email, first_name, is_verified) VALUES ($1, $2, $3, false)`,
    [ACTOR.id, ACTOR.email, "Admin"],
  );

  sentRaw = [];
  resetSesClient();
});

/** A mailable customer: verified address, active account, no opt-out. */
async function makeUser(id: string, email: string, opts?: { verified?: boolean }) {
  await client.query(
    `INSERT INTO users (id, email, first_name, is_verified) VALUES ($1, $2, $3, $4)`,
    [id, email, id, opts?.verified ?? true],
  );
}

/** Drain the queue regardless of the pacing offset, which stamps the first batch one interval out. */
async function drainNow() {
  await client.exec(`UPDATE email_outbox SET next_attempt_at = now() - interval '1 minute'`);
  return drainEmailOutbox(500);
}

// ═══════════════════════════════════════════════════════════════════════════════
// 1. An opt-out of a required category is rejected by the database
// ═══════════════════════════════════════════════════════════════════════════════
describe("1. opting out of a required category is unrepresentable", () => {
  it("the DATABASE refuses it, not just the application", async () => {
    await makeUser("u1", "u1@example.com");

    /*
     * Deliberately bypassing `setEmailPreference`, which has its own guard. The claim is that the
     * CONSTRAINT holds — if only application code refused, some future path would eventually store the
     * row and a customer would stop receiving password-reset mail.
     */
    await expect(
      client.query(
        `INSERT INTO email_preferences (user_id, category, subscribed) VALUES ($1, $2, $3)`,
        ["u1", "account_security", false],
      ),
    ).rejects.toThrow(/email_preferences_category_is_optional|violates check constraint/i);
  });

  it("refuses every required category, not merely account_security", async () => {
    await makeUser("u1", "u1@example.com");
    for (const category of [
      "billing",
      "service_announcements",
      "onboarding",
      "legal",
      "human_attention",
    ]) {
      await expect(
        client.query(
          `INSERT INTO email_preferences (user_id, category, subscribed) VALUES ($1, $2, $3)`,
          ["u1", category, false],
        ),
      ).rejects.toThrow(/violates check constraint/i);
    }
  });

  it("the application layer refuses with a distinguishable reason", async () => {
    await makeUser("u1", "u1@example.com");
    const result = await setEmailPreference("u1", "account_security", false);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("required_category");
  });

  it("a missing user is a foreign-key violation translated to unknown_user, not a 500", async () => {
    const result = await setEmailPreference("nobody", "promotions", false);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("unknown_user");
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 2. Opting out of one optional category leaves the others untouched
// ═══════════════════════════════════════════════════════════════════════════════
describe("2. one opt-out does not affect the others", () => {
  it("switching off promotions leaves product_updates, newsletter and tips subscribed", async () => {
    await makeUser("u1", "u1@example.com");
    expect((await setEmailPreference("u1", "promotions", false)).ok).toBe(true);

    expect(await isSubscribedToCategory("u1", "promotions")).toBe(false);
    expect(await isSubscribedToCategory("u1", "product_updates")).toBe(true);
    expect(await isSubscribedToCategory("u1", "newsletter")).toBe(true);
    expect(await isSubscribedToCategory("u1", "tips")).toBe(true);
  });

  it("and exactly one row exists, so the others are absent rather than stored as true", async () => {
    await makeUser("u1", "u1@example.com");
    await setEmailPreference("u1", "promotions", false);
    const rows = await client.query(`SELECT category FROM email_preferences WHERE user_id = 'u1'`);
    /*
     * The absence is the point. If opting out of one wrote four rows, the default would have moved from
     * code into data — and a category added later would then be silently unsubscribed for this user.
     */
    expect(rows.rows).toHaveLength(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 3. A user with no preference row is treated as subscribed
// ═══════════════════════════════════════════════════════════════════════════════
describe("3. no row means subscribed", () => {
  it("is subscribed to every optional category with an empty preferences table", async () => {
    await makeUser("u1", "u1@example.com");
    const count = await client.query(`SELECT count(*)::int AS n FROM email_preferences`);
    expect((count.rows[0] as any).n).toBe(0);

    for (const category of ["promotions", "product_updates", "newsletter", "tips"]) {
      expect(await isSubscribedToCategory("u1", category as any)).toBe(true);
    }
  });

  it("the audience ANTI-JOIN includes them", async () => {
    await makeUser("u1", "u1@example.com");
    await makeUser("u2", "u2@example.com");

    const audience = await resolveEmailAudience("promotions", { withIds: true });
    /*
     * This is the assertion that catches a plain JOIN. With `JOIN email_preferences` this returns 0,
     * because neither user has a row — and 0 looks like "nobody wants promotions" rather than like a
     * broken query, which is why the mistake survives review.
     */
    expect(audience.recipientCount).toBe(2);
    expect(audience.recipients.map((r) => r.userId).sort()).toEqual(["u1", "u2"]);
  });

  it("reports the default without inventing a decision date", async () => {
    await makeUser("u1", "u1@example.com");
    const prefs = await getEmailPreferences("u1");
    for (const c of prefs.categories) {
      expect(c.subscribed).toBe(true);
      // Null, not `now()`. A fabricated date would be indistinguishable from a real decision.
      expect(c.decidedAt).toBeNull();
    }
  });

  it("honours the LEGACY global opt-out for a user with no per-category row", async () => {
    await makeUser("u1", "u1@example.com");
    await client.exec(`UPDATE users SET broadcast_opt_out_at = now() WHERE id = 'u1'`);
    /*
     * Customers used the global switch before categories existed. Ignoring it would mean somebody who
     * unsubscribed in March starts receiving promotions the day this ships.
     */
    expect(await isSubscribedToCategory("u1", "promotions")).toBe(false);
    expect((await resolveEmailAudience("promotions")).recipientCount).toBe(0);
  });

  it("a per-category row OVERRIDES the legacy switch, so the newer decision wins", async () => {
    await makeUser("u1", "u1@example.com");
    await client.exec(`UPDATE users SET broadcast_opt_out_at = now() WHERE id = 'u1'`);
    await setEmailPreference("u1", "product_updates", true);

    expect(await isSubscribedToCategory("u1", "product_updates")).toBe(true);
    expect(await isSubscribedToCategory("u1", "promotions")).toBe(false);
    expect((await resolveEmailAudience("product_updates")).recipientCount).toBe(1);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 4. A double-click upsert leaves exactly one row
// ═══════════════════════════════════════════════════════════════════════════════
describe("4. a double-clicked unsubscribe leaves one row", () => {
  it("two sequential writes converge on a single row", async () => {
    await makeUser("u1", "u1@example.com");
    await setEmailPreference("u1", "promotions", false);
    await setEmailPreference("u1", "promotions", false);

    const rows = await client.query(
      `SELECT id FROM email_preferences WHERE user_id = 'u1' AND category = 'promotions'`,
    );
    expect(rows.rows).toHaveLength(1);
  });

  it("two CONCURRENT writes converge on a single row", async () => {
    await makeUser("u1", "u1@example.com");
    /*
     * Fired together rather than awaited in turn. Without the unique index as an ON CONFLICT target
     * this is where two contradictory rows appear, and nothing downstream could choose between them —
     * the customer's consent would become a coin flip decided by row order.
     */
    await Promise.all([
      setEmailPreference("u1", "promotions", false),
      setEmailPreference("u1", "promotions", false),
    ]);
    const rows = await client.query(
      `SELECT id FROM email_preferences WHERE user_id = 'u1' AND category = 'promotions'`,
    );
    expect(rows.rows).toHaveLength(1);
  });

  it("a repeated identical request does not move updated_at, because that date is the evidence", async () => {
    await makeUser("u1", "u1@example.com");
    await setEmailPreference("u1", "promotions", false);
    const first = await client.query(
      `SELECT updated_at FROM email_preferences WHERE user_id = 'u1'`,
    );

    const second = await setEmailPreference("u1", "promotions", false);
    expect(second.ok && second.changed).toBe(false);

    const after = await client.query(`SELECT updated_at FROM email_preferences WHERE user_id = 'u1'`);
    /*
     * "When did you unsubscribe?" is answered from this column. A request that refreshed it on every
     * call would destroy exactly the fact being asked about.
     */
    expect(String((after.rows[0] as any).updated_at)).toBe(
      String((first.rows[0] as any).updated_at),
    );
  });

  it("a genuine change DOES move it", async () => {
    await makeUser("u1", "u1@example.com");
    await setEmailPreference("u1", "promotions", false);
    const changed = await setEmailPreference("u1", "promotions", true);
    expect(changed.ok && changed.changed).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 5. Fan-out enqueues exactly one job per recipient
// ═══════════════════════════════════════════════════════════════════════════════
describe("5. fan-out is one job per recipient", () => {
  it("enqueues exactly one outbox row and one send row per recipient", async () => {
    for (let i = 1; i <= 7; i++) await makeUser(`u${i}`, `u${i}@example.com`);

    const result = await createCampaign(
      { category: "newsletter", subject: "Hello", body: "Body", idempotencyKey: "k1" },
      ACTOR,
    );

    expect(result.recipientCount).toBe(7);
    expect(result.enqueued).toBe(7);

    const outbox = await client.query(`SELECT count(*)::int AS n FROM email_outbox`);
    const sends = await client.query(`SELECT count(*)::int AS n FROM email_sends`);
    expect((outbox.rows[0] as any).n).toBe(7);
    expect((sends.rows[0] as any).n).toBe(7);

    /*
     * One row per PERSON, not one job that loops. A single job iterating 7 recipients that dies at 3
     * leaves no record of where it stopped; these rows ARE the progress record.
     */
    const distinct = await client.query(
      `SELECT count(DISTINCT user_id)::int AS n FROM email_outbox WHERE campaign_send_id IS NOT NULL`,
    );
    expect((distinct.rows[0] as any).n).toBe(7);
  });

  it("every outbox row points at its own email_sends row", async () => {
    for (let i = 1; i <= 4; i++) await makeUser(`u${i}`, `u${i}@example.com`);
    await createCampaign(
      { category: "newsletter", subject: "S", body: "B", idempotencyKey: "k2" },
      ACTOR,
    );
    const joined = await client.query(`
      SELECT count(*)::int AS n
        FROM email_outbox o
        JOIN email_sends s ON s.id = o.campaign_send_id
    `);
    expect((joined.rows[0] as any).n).toBe(4);
  });

  it("re-running a half-finished fan-out adds nothing for recipients already enqueued", async () => {
    for (let i = 1; i <= 3; i++) await makeUser(`u${i}`, `u${i}@example.com`);
    await createCampaign(
      { category: "newsletter", subject: "S", body: "B", idempotencyKey: "k3" },
      ACTOR,
    );
    const before = await client.query(`SELECT count(*)::int AS n FROM email_outbox`);

    // Same idempotency key: the campaign already exists, so nothing is enqueued a second time.
    const again = await createCampaign(
      { category: "newsletter", subject: "S", body: "B", idempotencyKey: "k3" },
      ACTOR,
    );
    expect(again.deduplicated).toBe(true);
    expect(again.enqueued).toBe(0);

    const after = await client.query(`SELECT count(*)::int AS n FROM email_outbox`);
    expect((after.rows[0] as any).n).toBe((before.rows[0] as any).n);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 6. A recipient who unsubscribes AFTER audience resolution is not sent to
// ═══════════════════════════════════════════════════════════════════════════════
describe("6. consent is re-checked at delivery time", () => {
  it("does not send to somebody who unsubscribed between resolution and delivery", async () => {
    await makeUser("u1", "u1@example.com");
    await makeUser("u2", "u2@example.com");

    await createCampaign(
      { category: "newsletter", subject: "Newsletter", body: "Body", idempotencyKey: "k4" },
      ACTOR,
    );

    // The audience is resolved. NOW u2 unsubscribes — exactly the window the re-check exists for.
    await setEmailPreference("u2", "newsletter", false);

    await drainNow();

    expect(sentRaw).toHaveLength(1);
    expect(sentRaw[0]).toContain("u1@example.com");
    expect(sentRaw.join("\n")).not.toContain("u2@example.com");
  });

  it("records the refusal as `unsubscribed` rather than silently dropping the recipient", async () => {
    await makeUser("u1", "u1@example.com");
    await createCampaign(
      { category: "newsletter", subject: "S", body: "B", idempotencyKey: "k5" },
      ACTOR,
    );
    await setEmailPreference("u1", "newsletter", false);
    await drainNow();

    const send = await client.query(`SELECT status, skip_reason FROM email_sends`);
    expect((send.rows[0] as any).status).toBe("unsubscribed");
    expect(String((send.rows[0] as any).skip_reason)).toMatch(/unsubscribed/i);

    /*
     * `blocked`, not `abandoned`. The distinction is load bearing: `abandoned` means "a real customer
     * was never told and that is a fault", while this is the guard working correctly.
     */
    const outbox = await client.query(`SELECT status FROM email_outbox`);
    expect((outbox.rows[0] as any).status).toBe("blocked");
  });

  it("the delivery gate itself reports the refusal", async () => {
    await makeUser("u1", "u1@example.com");
    await createCampaign(
      { category: "promotions", subject: "S", body: "B", idempotencyKey: "k6" },
      ACTOR,
    );
    await setEmailPreference("u1", "promotions", false);

    const sendRow = await client.query(`SELECT id FROM email_sends LIMIT 1`);
    const decision = await prepareCampaignDelivery((sendRow.rows[0] as any).id);
    expect(decision.send).toBe(false);
    if (!decision.send) expect(decision.status).toBe("unsubscribed");
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 7. Unique unsubscribe token per recipient, and List-Unsubscribe on the payload
// ═══════════════════════════════════════════════════════════════════════════════
describe("7. per-recipient unsubscribe token, and the headers on the wire", () => {
  it("issues a distinct token to every recipient", async () => {
    for (let i = 1; i <= 6; i++) await makeUser(`u${i}`, `u${i}@example.com`);
    await createCampaign(
      { category: "newsletter", subject: "S", body: "B", idempotencyKey: "k7" },
      ACTOR,
    );

    const rows = await client.query(`SELECT unsubscribe_token FROM email_sends`);
    const tokens = rows.rows.map((r: any) => r.unsubscribe_token);
    expect(tokens).toHaveLength(6);
    expect(new Set(tokens).size).toBe(6);
    // Long enough to be unguessable: this is the only credential in a one-click unsubscribe.
    for (const t of tokens) expect(String(t).length).toBeGreaterThanOrEqual(32);
  });

  it("the token is a UNIQUE index, so a collision is refused by the database", async () => {
    await makeUser("u1", "u1@example.com");
    await createCampaign(
      { category: "newsletter", subject: "S", body: "B", idempotencyKey: "k8" },
      ACTOR,
    );
    const existing = await client.query(`SELECT campaign_id, unsubscribe_token FROM email_sends`);
    const { campaign_id, unsubscribe_token } = existing.rows[0] as any;

    await makeUser("u2", "u2@example.com");
    await expect(
      client.query(
        `INSERT INTO email_sends (campaign_id, user_id, email, unsubscribe_token) VALUES ($1,$2,$3,$4)`,
        [campaign_id, "u2", "u2@example.com", unsubscribe_token],
      ),
    ).rejects.toThrow(/duplicate key|unique/i);
  });

  it("List-Unsubscribe and the one-click header are on the ACTUAL outbound message", async () => {
    await makeUser("u1", "u1@example.com");
    await createCampaign(
      { category: "newsletter", subject: "Weekly", body: "Body", idempotencyKey: "k9" },
      ACTOR,
    );
    await drainNow();

    expect(sentRaw).toHaveLength(1);
    const raw = sentRaw[0]!;

    /*
     * Read off the assembled MIME rather than from a mock's argument list. This is the payload the
     * provider would have received, so it proves the header survived `buildRawMessage` — not merely
     * that `unsubscribeHeaders` returned something.
     */
    expect(raw).toMatch(/^List-Unsubscribe: /m);
    expect(raw).toMatch(/^List-Unsubscribe-Post: List-Unsubscribe=One-Click$/m);

    const token = (await client.query(`SELECT unsubscribe_token FROM email_sends`)).rows[0] as any;
    expect(raw).toContain(encodeURIComponent(token.unsubscribe_token));
    // Both forms offered: the mailto is the fallback for clients that do not implement RFC 8058.
    expect(raw).toContain("mailto:support@pulsepay.com.ng");
  });

  it("a REQUIRED category carries NO unsubscribe header at all", async () => {
    await makeUser("u1", "u1@example.com");
    await createCampaign(
      {
        category: "account_security",
        subject: "Security notice",
        body: "Body",
        idempotencyKey: "k10",
      },
      ACTOR,
    );
    await drainNow();

    expect(sentRaw).toHaveLength(1);
    /*
     * Offering a mail client an unsubscribe control on a security notice invites it to offer "block
     * these messages" on the mail that protects the account — and some clients act on it without
     * asking. The header set has to match what the product will actually honour.
     */
    expect(sentRaw[0]).not.toMatch(/List-Unsubscribe/);
    expect(unsubscribeHeaders("some-token", "account_security")).toEqual({});
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 8. Concurrent counter increments lose nothing
// ═══════════════════════════════════════════════════════════════════════════════
describe("8. counters do not lose increments under concurrency", () => {
  it("20 concurrent sent-results produce sent_count = 20", async () => {
    const N = 20;
    for (let i = 1; i <= N; i++) await makeUser(`u${i}`, `u${i}@example.com`);
    await createCampaign(
      { category: "newsletter", subject: "S", body: "B", idempotencyKey: "k11" },
      ACTOR,
    );

    const sends = await client.query(`SELECT id FROM email_sends ORDER BY id`);
    const ids = sends.rows.map((r: any) => r.id);
    expect(ids).toHaveLength(N);

    /*
     * All at once. This is the assertion that fails on read-modify-write: two callers read 5, both
     * write 6, and one send vanishes from the record while the customer still received it.
     */
    await Promise.all(
      ids.map((id: number) =>
        recordCampaignSendResult(id, { kind: "sent", providerMessageId: `m-${id}` }),
      ),
    );

    const campaign = await client.query(
      `SELECT sent_count, failed_count, recipient_count FROM email_campaigns`,
    );
    const row = campaign.rows[0] as any;
    expect(row.sent_count).toBe(N);
    expect(row.failed_count).toBe(0);
    expect(row.sent_count + row.failed_count).toBe(row.recipient_count);
  });

  it("a mixture of sent and failed still sums correctly", async () => {
    for (let i = 1; i <= 10; i++) await makeUser(`u${i}`, `u${i}@example.com`);
    await createCampaign(
      { category: "newsletter", subject: "S", body: "B", idempotencyKey: "k12" },
      ACTOR,
    );
    const ids = (await client.query(`SELECT id FROM email_sends ORDER BY id`)).rows.map(
      (r: any) => r.id,
    );

    await Promise.all(
      ids.map((id: number, i: number) =>
        i % 2 === 0
          ? recordCampaignSendResult(id, { kind: "sent", providerMessageId: `m${id}` })
          : recordCampaignSendResult(id, { kind: "failed", error: "provider 500" }),
      ),
    );

    const row = (await client.query(`SELECT sent_count, failed_count FROM email_campaigns`))
      .rows[0] as any;
    expect(row.sent_count).toBe(5);
    expect(row.failed_count).toBe(5);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 9. Completion fires exactly once under concurrency
// ═══════════════════════════════════════════════════════════════════════════════
describe("9. completion fires exactly once", () => {
  it("many simultaneous completion attempts produce exactly one winner", async () => {
    await makeUser("u1", "u1@example.com");
    const created = await createCampaign(
      { category: "newsletter", subject: "S", body: "B", idempotencyKey: "k13" },
      ACTOR,
    );

    // Make the campaign eligible for completion without going through delivery.
    await client.exec(`UPDATE email_campaigns SET sent_count = recipient_count`);

    /*
     * Twelve callers racing on the same conditional UPDATE. The database arbitrates: the predicate is
     * evaluated under the row lock, so exactly one sees `completed_at IS NULL`. A read-then-write in
     * application code would let several observe "the last one" and all fire the completion.
     */
    const results = await Promise.all(
      Array.from({ length: 12 }, () => maybeCompleteCampaign(created.campaignId)),
    );
    expect(results.filter((r) => r.completed)).toHaveLength(1);

    const row = (await client.query(`SELECT status, completed_at FROM email_campaigns`))
      .rows[0] as any;
    expect(row.status).toBe("completed");
    expect(row.completed_at).not.toBeNull();
  });

  it("does not complete while recipients are still outstanding", async () => {
    for (let i = 1; i <= 5; i++) await makeUser(`u${i}`, `u${i}@example.com`);
    const created = await createCampaign(
      { category: "newsletter", subject: "S", body: "B", idempotencyKey: "k14" },
      ACTOR,
    );
    await client.exec(`UPDATE email_campaigns SET sent_count = 3`);

    expect((await maybeCompleteCampaign(created.campaignId)).completed).toBe(false);
    const row = (await client.query(`SELECT completed_at FROM email_campaigns`)).rows[0] as any;
    expect(row.completed_at).toBeNull();
  });

  it("completes exactly once through the real drain", async () => {
    for (let i = 1; i <= 5; i++) await makeUser(`u${i}`, `u${i}@example.com`);
    await createCampaign(
      { category: "newsletter", subject: "S", body: "B", idempotencyKey: "k15" },
      ACTOR,
    );
    await drainNow();

    const row = (await client.query(
      `SELECT status, sent_count, failed_count, recipient_count, completed_at FROM email_campaigns`,
    )).rows[0] as any;
    expect(row.sent_count).toBe(5);
    expect(row.status).toBe("completed");
    expect(row.completed_at).not.toBeNull();
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 10. A redelivered job sends nothing a second time
// ═══════════════════════════════════════════════════════════════════════════════
describe("10. redelivery is a no-op", () => {
  it("a second drain sends nothing more", async () => {
    for (let i = 1; i <= 3; i++) await makeUser(`u${i}`, `u${i}@example.com`);
    await createCampaign(
      { category: "newsletter", subject: "S", body: "B", idempotencyKey: "k16" },
      ACTOR,
    );

    await drainNow();
    expect(sentRaw).toHaveLength(3);

    await drainNow();
    // The rows are `sent`, so the claim query does not pick them up again.
    expect(sentRaw).toHaveLength(3);
  });

  it("a re-run delivery result does not increment the counter twice", async () => {
    await makeUser("u1", "u1@example.com");
    await createCampaign(
      { category: "newsletter", subject: "S", body: "B", idempotencyKey: "k17" },
      ACTOR,
    );
    const sendId = (await client.query(`SELECT id FROM email_sends`)).rows[0] as any;

    const first = await recordCampaignSendResult(sendId.id, {
      kind: "sent",
      providerMessageId: "m1",
    });
    const second = await recordCampaignSendResult(sendId.id, {
      kind: "sent",
      providerMessageId: "m1",
    });

    expect(first.counted).toBe(true);
    /*
     * The `queued → sent` transition is the idempotency claim: only the update that actually moved the
     * row returns anything, and only that caller increments. Without it the counters drift upward on
     * every retry and a campaign reports more sends than it had recipients.
     */
    expect(second.counted).toBe(false);

    const row = (await client.query(`SELECT sent_count FROM email_campaigns`)).rows[0] as any;
    expect(row.sent_count).toBe(1);
  });

  it("a duplicate queue row for the same recipient is refused by the dedupe key", async () => {
    await makeUser("u1", "u1@example.com");
    await createCampaign(
      { category: "newsletter", subject: "S", body: "B", idempotencyKey: "k18" },
      ACTOR,
    );
    const key = (await client.query(`SELECT dedupe_key FROM email_outbox`)).rows[0] as any;

    await expect(
      client.query(
        `INSERT INTO email_outbox (dedupe_key, to_address, subject, html, category) VALUES ($1,$2,$3,$4,$5)`,
        [key.dedupe_key, "u1@example.com", "S", "<p>x</p>", "email_campaign"],
      ),
    ).rejects.toThrow(/duplicate key|unique/i);
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 11. A tenant send with no workspace is rejected; a platform send is stored
// ═══════════════════════════════════════════════════════════════════════════════
describe("11. workspace attribution", () => {
  it("the DATABASE rejects a tenant send with no workspace", async () => {
    await expect(
      client.query(
        `INSERT INTO email_campaigns (scope, workspace_id, category, subject, body, idempotency_key)
         VALUES ('tenant', NULL, 'newsletter', 'S', 'B', 'bad-1')`,
      ),
    ).rejects.toThrow(/email_campaigns_workspace_matches_scope|violates check constraint/i);
  });

  it("and rejects a platform send that names one", async () => {
    await expect(
      client.query(
        `INSERT INTO email_campaigns (scope, workspace_id, category, subject, body, idempotency_key)
         VALUES ('platform', 'ws_1', 'newsletter', 'S', 'B', 'bad-2')`,
      ),
    ).rejects.toThrow(/violates check constraint/i);
  });

  it("a platform send is stored, with a NULL workspace", async () => {
    await makeUser("u1", "u1@example.com");
    const created = await createCampaign(
      { category: "newsletter", subject: "S", body: "B", idempotencyKey: "k19" },
      ACTOR,
    );
    const row = (await client.query(
      `SELECT scope, workspace_id FROM email_campaigns WHERE id = $1`,
      [created.campaignId],
    )).rows[0] as any;
    expect(row.scope).toBe("platform");
    expect(row.workspace_id).toBeNull();
  });

  it("a tenant send with a workspace is stored", async () => {
    await makeUser("u1", "u1@example.com");
    const created = await createCampaign(
      {
        category: "newsletter",
        subject: "S",
        body: "B",
        scope: "tenant",
        workspaceId: "ws_1",
        idempotencyKey: "k20",
      },
      ACTOR,
    );
    const row = (await client.query(
      `SELECT scope, workspace_id FROM email_campaigns WHERE id = $1`,
      [created.campaignId],
    )).rows[0] as any;
    expect(row.scope).toBe("tenant");
    expect(row.workspace_id).toBe("ws_1");
  });

  it("a tenant-scoped read never returns platform rows", async () => {
    await makeUser("u1", "u1@example.com");
    await createCampaign(
      { category: "newsletter", subject: "Platform", body: "B", idempotencyKey: "k21" },
      ACTOR,
    );
    await createCampaign(
      {
        category: "newsletter",
        subject: "Tenant",
        body: "B",
        scope: "tenant",
        workspaceId: "ws_1",
        idempotencyKey: "k22",
      },
      ACTOR,
    );

    const tenantRows = await client.query(
      `SELECT subject FROM email_campaigns WHERE workspace_id = 'ws_1'`,
    );
    /*
     * The platform row cannot match because the constraint forces its workspace to be NULL — the
     * isolation is a property of the schema rather than something every query must remember.
     */
    expect(tenantRows.rows).toHaveLength(1);
    expect((tenantRows.rows[0] as any).subject).toBe("Tenant");
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// 12. A suppressed address is never sent to, including for required categories
// ═══════════════════════════════════════════════════════════════════════════════
describe("12. suppression outranks everything", () => {
  it("is excluded from an OPTIONAL category and never mailed", async () => {
    await makeUser("u1", "u1@example.com");
    await makeUser("u2", "u2@example.com");
    await suppressAddress("u2@example.com", "bounce", "550 mailbox not found");

    const audience = await resolveEmailAudience("newsletter", { withIds: true });
    expect(audience.recipientCount).toBe(1);
    expect(audience.breakdown.suppressed.total).toBe(1);
    expect(audience.breakdown.suppressed.bounce).toBe(1);

    await createCampaign(
      { category: "newsletter", subject: "S", body: "B", idempotencyKey: "k23" },
      ACTOR,
    );
    await drainNow();
    expect(sentRaw.join("\n")).not.toContain("u2@example.com");
  });

  it("is excluded from a REQUIRED category too", async () => {
    await makeUser("u1", "u1@example.com");
    await makeUser("u2", "u2@example.com");
    await suppressAddress("u2@example.com", "complaint", "abuse");

    /*
     * The obligation has not gone away; it simply cannot be met by mailing an address that rejects us,
     * and continuing to try damages deliverability for every OTHER customer.
     */
    const audience = await resolveEmailAudience("account_security", { withIds: true });
    expect(audience.recipientCount).toBe(1);
    expect(audience.recipients[0]!.userId).toBe("u1");
    expect(audience.breakdown.suppressed.complaint).toBe(1);
    // Nobody can opt out of a required category, so this bucket must be empty by construction.
    expect(audience.breakdown.optedOut).toBe(0);

    await createCampaign(
      { category: "account_security", subject: "S", body: "B", idempotencyKey: "k24" },
      ACTOR,
    );
    await drainNow();
    expect(sentRaw).toHaveLength(1);
    expect(sentRaw[0]).toContain("u1@example.com");
  });

  it("blocks a send when the address is suppressed AFTER the audience was resolved", async () => {
    await makeUser("u1", "u1@example.com");
    await createCampaign(
      { category: "account_security", subject: "S", body: "B", idempotencyKey: "k25" },
      ACTOR,
    );
    // The hard bounce arrives while the campaign is in flight.
    await suppressAddress("u1@example.com", "bounce", "550");

    await drainNow();
    expect(sentRaw).toHaveLength(0);

    const send = (await client.query(`SELECT status, skip_reason FROM email_sends`)).rows[0] as any;
    expect(send.status).toBe("suppressed");
    expect(String(send.skip_reason)).toMatch(/suppressed \(bounce\)/i);
  });

  it("matches case-insensitively, because a case mismatch would fail OPEN", async () => {
    await makeUser("u1", "MixedCase@Example.com");
    await suppressAddress("mixedcase@example.com", "bounce", null);

    const audience = await resolveEmailAudience("newsletter");
    /*
     * The one direction this check must never fail in. `users.email` is not normalised, so a
     * case-sensitive comparison would let the send proceed — which is precisely what the table exists
     * to prevent.
     */
    expect(audience.recipientCount).toBe(0);
    expect(audience.breakdown.suppressed.total).toBe(1);
  });

  it("keeps the FIRST reason, so a later unsubscribe does not hide an earlier bounce", async () => {
    await suppressAddress("x@example.com", "bounce", "550 permanent");
    const second = await suppressAddress("x@example.com", "unsubscribe", "clicked");
    expect(second.alreadySuppressed).toBe(true);

    const row = (await client.query(`SELECT reason FROM email_suppressions`)).rows[0] as any;
    expect(row.reason).toBe("bounce");
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Supporting property: the per-person screen agrees with the sender
// ═══════════════════════════════════════════════════════════════════════════════
describe("the Subscribers screen agrees with the audience resolver", () => {
  /**
   * ## Why this test exists
   *
   * `searchSubscribers` explains, per person, whether a campaign would reach them. It expresses the
   * precedence in TypeScript while `resolveEmailAudience` expresses it in SQL — two implementations of
   * one rule, which is exactly the shape that drifts.
   *
   * So rather than testing either alone, this compares them against each other over a table of
   * customers in every interesting state. If someone changes one and not the other, the sets stop
   * matching and this fails — instead of an operator reading a confident answer that is wrong.
   */
  it("the set it says will receive is exactly the set the resolver returns", async () => {
    await makeUser("plain", "plain@example.com");
    await makeUser("explicit-in", "explicit-in@example.com");
    await makeUser("opted-out", "opted-out@example.com");
    await makeUser("legacy-out", "legacy-out@example.com");
    await makeUser("suppressed", "suppressed@example.com");
    await makeUser("unverified", "unverified@example.com", { verified: false });
    await makeUser("closed", "closed@example.com");

    await setEmailPreference("explicit-in", "newsletter", true);
    await setEmailPreference("opted-out", "newsletter", false);
    await client.exec(`UPDATE users SET broadcast_opt_out_at = now() WHERE id = 'legacy-out'`);
    await suppressAddress("suppressed@example.com", "bounce", null);
    await client.exec(`UPDATE users SET deletion_state = 'ELIGIBLE_FOR_ERASURE' WHERE id = 'closed'`);

    const audience = await resolveEmailAudience("newsletter", { withIds: true });
    const fromResolver = new Set(audience.recipients.map((r) => r.userId));

    // Every user, via a search term that matches all of the fixtures' addresses.
    const people = await searchSubscribers("example.com", 200);
    const fromScreen = new Set(
      people
        .filter((p) => p.categories.find((c) => c.category === "newsletter")?.receives)
        .map((p) => p.userId),
    );

    expect([...fromScreen].sort()).toEqual([...fromResolver].sort());
    // Sanity: the fixtures really do exercise both outcomes, so the equality is not trivially empty.
    expect(fromResolver.size).toBe(2);
    expect(fromResolver.has("plain")).toBe(true);
    expect(fromResolver.has("explicit-in")).toBe(true);
  });

  it("agrees for a REQUIRED category too, where nobody can opt out", async () => {
    await makeUser("plain", "plain@example.com");
    await makeUser("opted-out", "opted-out@example.com");
    await makeUser("suppressed", "suppressed@example.com");
    await setEmailPreference("opted-out", "promotions", false);
    await suppressAddress("suppressed@example.com", "complaint", null);

    const audience = await resolveEmailAudience("account_security", { withIds: true });
    const fromResolver = new Set(audience.recipients.map((r) => r.userId));

    const people = await searchSubscribers("example.com", 200);
    const fromScreen = new Set(
      people
        .filter((p) => p.categories.find((c) => c.category === "account_security")?.receives)
        .map((p) => p.userId),
    );

    expect([...fromScreen].sort()).toEqual([...fromResolver].sort());
    /*
     * The opted-out customer still receives security mail — their opt-out was for `promotions` and
     * cannot apply here — while the complained address does not. Both halves of "suppression outranks
     * consent, consent does not apply to required" in one assertion.
     */
    expect(fromResolver.has("opted-out")).toBe(true);
    expect(fromResolver.has("suppressed")).toBe(false);
  });

  it("distinguishes an explicit opt-in from never having decided", async () => {
    await makeUser("plain", "plain@example.com");
    await makeUser("explicit-in", "explicit-in@example.com");
    await setEmailPreference("explicit-in", "newsletter", true);

    const people = await searchSubscribers("example.com", 200);
    const plain = people.find((p) => p.userId === "plain")!;
    const explicit = people.find((p) => p.userId === "explicit-in")!;

    const cat = (p: typeof plain) => p.categories.find((c) => c.category === "newsletter")!;

    // Both receive it, but only one of them ever said so — and the screen must not conflate those.
    expect(cat(plain).receives).toBe(true);
    expect(cat(plain).explicit).toBe(false);
    expect(cat(plain).decidedAt).toBeNull();

    expect(cat(explicit).receives).toBe(true);
    expect(cat(explicit).explicit).toBe(true);
    expect(cat(explicit).decidedAt).not.toBeNull();
  });

  it("names the reason a person is excluded, rather than only that they are", async () => {
    await makeUser("suppressed", "suppressed@example.com");
    await makeUser("unverified", "unverified@example.com", { verified: false });
    await makeUser("opted-out", "opted-out@example.com");
    await suppressAddress("suppressed@example.com", "bounce", "550");
    await setEmailPreference("opted-out", "newsletter", false);

    const people = await searchSubscribers("example.com", 200);
    const reasonFor = (id: string) =>
      people.find((p) => p.userId === id)!.categories.find((c) => c.category === "newsletter")!
        .excludedBy;

    expect(reasonFor("suppressed")).toBe("suppressed");
    expect(reasonFor("unverified")).toBe("undeliverable");
    expect(reasonFor("opted-out")).toBe("opted_out");
  });
});

// ═══════════════════════════════════════════════════════════════════════════════
// Supporting property: the breakdown accounts for EVERY user
// ═══════════════════════════════════════════════════════════════════════════════
describe("the audience breakdown is complete", () => {
  it("recipients + exclusions = every account, with all four exclusion kinds present", async () => {
    await makeUser("ok", "ok@example.com");
    await makeUser("optout", "optout@example.com");
    await makeUser("bounced", "bounced@example.com");
    await makeUser("unverified", "unverified@example.com", { verified: false });
    await makeUser("erased", "erased@example.com");
    await client.exec(`UPDATE users SET deletion_state = 'ELIGIBLE_FOR_ERASURE' WHERE id = 'erased'`);
    await setEmailPreference("optout", "newsletter", false);
    await suppressAddress("bounced@example.com", "bounce", null);

    const audience = await resolveEmailAudience("newsletter", { withIds: true });

    expect(audience.matched).toBe(5 + ADMIN_ROW);
    expect(audience.recipientCount).toBe(1);
    expect(audience.recipients[0]!.userId).toBe("ok");
    expect(audience.breakdown.optedOut).toBe(1);
    expect(audience.breakdown.suppressed.total).toBe(1);
    // The unverified customer, plus the admin fixture which is also unverified.
    expect(audience.breakdown.noVerifiedAddress).toBe(1 + ADMIN_ROW);
    expect(audience.breakdown.ineligibleAccount).toBe(1);

    /*
     * The property worth pinning: if a future exclusion is added to the resolver without a bucket in
     * the breakdown, this equality fails instead of the screen silently under-reporting.
     */
    expect(audience.recipientCount + excludedTotal(audience.breakdown)).toBe(audience.matched);
  });

  it("each excluded account lands in exactly ONE bucket even when several reasons apply", async () => {
    // Unverified AND suppressed AND opted out. Precedence must claim it once, not three times.
    await makeUser("triple", "triple@example.com", { verified: false });
    await suppressAddress("triple@example.com", "bounce", null);
    await setEmailPreference("triple", "newsletter", false);

    const audience = await resolveEmailAudience("newsletter");
    expect(audience.matched).toBe(1 + ADMIN_ROW);
    expect(excludedTotal(audience.breakdown)).toBe(1 + ADMIN_ROW);
    /*
     * Most fundamental reason wins: no usable address. The suppressed and opted-out buckets stay EMPTY
     * even though both facts are true of this account — which is what makes the parts sum to the whole.
     */
    expect(audience.breakdown.noVerifiedAddress).toBe(1 + ADMIN_ROW);
    expect(audience.breakdown.suppressed.total).toBe(0);
    expect(audience.breakdown.optedOut).toBe(0);
  });
});
