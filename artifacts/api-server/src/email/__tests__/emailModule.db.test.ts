import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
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
const { resolveEmailAudience, excludedTotal, sampleRecipients } = await import("../audience.js");
const {
  campaignDetail,
  createCampaign,
  maybeCompleteCampaign,
  recordCampaignSendResult,
  prepareCampaignDelivery,
  unsubscribeHeaders,
} = await import("../campaigns.js");
const { drainEmailOutbox } = await import("../worker.js");
const { __setSesModuleForTests, resetSesClient } = await import("../providers/SesProvider.js");

const ACTOR = { id: "admin-1", email: "admin@pulsepay.com.ng" };

const ADMIN_ROW = 1;

let sentRaw: string[] = [];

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

const USERS_DDL = `
  CREATE TABLE users (
    id                    varchar PRIMARY KEY,
    email                 varchar UNIQUE,
    first_name            varchar,
    last_name             varchar,
    is_verified           boolean NOT NULL DEFAULT false,
    kyc_tier              integer NOT NULL DEFAULT 0,
    /*
     * NOT NULL DEFAULT false, exactly as the model declares it. Suspension is its own exclusion bucket
     * -- reversible, unlike a closure -- so the audience predicate reads this column, and a nullable
     * local copy would make every unfiltered query return zero rows for the same reason a nullable
     * deletion_state once did: NOT (NULL = true) is NULL, which excludes.
     */
    is_suspended          boolean NOT NULL DEFAULT false,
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
  await client.query(
    `INSERT INTO users (id, email, first_name, is_verified) VALUES ($1, $2, $3, false)`,
    [ACTOR.id, ACTOR.email, "Admin"],
  );

  sentRaw = [];
  resetSesClient();
});

async function makeUser(
  id: string,
  email: string,
  opts?: { verified?: boolean; firstName?: string | null; lastName?: string | null; suspended?: boolean },
) {
  await client.query(
    `INSERT INTO users (id, email, first_name, last_name, is_verified, is_suspended)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      id,
      email,
      opts?.firstName === undefined ? id : opts.firstName,
      opts?.lastName ?? null,
      opts?.verified ?? true,
      opts?.suspended ?? false,
    ],
  );
}

function decodedParts(raw: string): { text: string; html: string } {
  const boundary = raw.match(/boundary="([^"]+)"/)?.[1];
  if (!boundary) return { text: "", html: "" };

  const out = { text: "", html: "" };
  for (const section of raw.split(`--${boundary}`)) {
    const isText = /Content-Type:\s*text\/plain/i.test(section);
    const isHtml = /Content-Type:\s*text\/html/i.test(section);
    if (!isText && !isHtml) continue;

    const payload = section.split(/\r\n\r\n/).slice(1).join("\r\n\r\n").replace(/\s+/g, "");
    if (!payload) continue;
    const decoded = Buffer.from(payload, "base64").toString("utf8");
    if (isText) out.text = decoded;
    else out.html = decoded;
  }
  return out;
}

function decodedBody(raw: string): string {
  return decodedParts(raw).html;
}

async function drainNow() {
  await client.exec(`UPDATE email_outbox SET next_attempt_at = now() - interval '1 minute'`);
  return drainEmailOutbox(500);
}

describe("1. opting out of a required category is unrepresentable", () => {
  it("the DATABASE refuses it, not just the application", async () => {
    await makeUser("u1", "u1@example.com");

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
    expect(rows.rows).toHaveLength(1);
  });
});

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
    expect(audience.recipientCount).toBe(2);
    expect(audience.recipients.map((r) => r.userId).sort()).toEqual(["u1", "u2"]);
  });

  it("reports the default without inventing a decision date", async () => {
    await makeUser("u1", "u1@example.com");
    const prefs = await getEmailPreferences("u1");
    for (const c of prefs.categories) {
      expect(c.subscribed).toBe(true);
      expect(c.decidedAt).toBeNull();
    }
  });

  it("honours the LEGACY global opt-out for a user with no per-category row", async () => {
    await makeUser("u1", "u1@example.com");
    await client.exec(`UPDATE users SET broadcast_opt_out_at = now() WHERE id = 'u1'`);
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

describe("6. consent is re-checked at delivery time", () => {
  it("does not send to somebody who unsubscribed between resolution and delivery", async () => {
    await makeUser("u1", "u1@example.com");
    await makeUser("u2", "u2@example.com");

    await createCampaign(
      { category: "newsletter", subject: "Newsletter", body: "Body", idempotencyKey: "k4" },
      ACTOR,
    );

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

    expect(raw).toMatch(/^List-Unsubscribe: /m);
    expect(raw).toMatch(/^List-Unsubscribe-Post: List-Unsubscribe=One-Click$/m);

    const token = (await client.query(`SELECT unsubscribe_token FROM email_sends`)).rows[0] as any;
    expect(raw).toContain(encodeURIComponent(token.unsubscribe_token));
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
    expect(sentRaw[0]).not.toMatch(/List-Unsubscribe/);
    expect(unsubscribeHeaders("some-token", "account_security")).toEqual({});
  });
});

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

describe("9. completion fires exactly once", () => {
  it("many simultaneous completion attempts produce exactly one winner", async () => {
    await makeUser("u1", "u1@example.com");
    const created = await createCampaign(
      { category: "newsletter", subject: "S", body: "B", idempotencyKey: "k13" },
      ACTOR,
    );

    await client.exec(`UPDATE email_campaigns SET sent_count = recipient_count`);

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
    expect(tenantRows.rows).toHaveLength(1);
    expect((tenantRows.rows[0] as any).subject).toBe("Tenant");
  });
});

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

    const audience = await resolveEmailAudience("account_security", { withIds: true });
    expect(audience.recipientCount).toBe(1);
    expect(audience.recipients[0]!.userId).toBe("u1");
    expect(audience.breakdown.suppressed.complaint).toBe(1);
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

describe("merge tags", () => {
  it("resolves each recipient's own name in the message that is actually sent", async () => {
    await makeUser("u1", "ada@example.com", { firstName: "Ada", lastName: "Okoro" });
    await makeUser("u2", "bola@example.com", { firstName: "Bola", lastName: "Ade" });

    await createCampaign(
      {
        category: "newsletter",
        subject: "A note for you",
        body: "Hi {{first_name}} {{last_name}},\n\nYour address is {{email}}.",
        idempotencyKey: "mt1",
      },
      ACTOR,
    );
    await drainNow();

    expect(sentRaw).toHaveLength(2);
    const ada = sentRaw.find((r) => r.includes("ada@example.com"))!;
    const bola = sentRaw.find((r) => r.includes("bola@example.com"))!;

    expect(decodedBody(ada)).toContain("Hi Ada Okoro");
    expect(decodedBody(ada)).toContain("ada@example.com");
    expect(decodedBody(bola)).toContain("Hi Bola Ade");
    expect(decodedBody(bola)).not.toContain("Ada");
  });

  it("falls back to 'there' when a customer has no first name, so the greeting still reads", async () => {
    await makeUser("u1", "noname@example.com", { firstName: null, lastName: null });
    await createCampaign(
      { category: "newsletter", subject: "Hello", body: "Hi {{first_name}},", idempotencyKey: "mt2" },
      ACTOR,
    );
    await drainNow();

    const body = decodedBody(sentRaw[0]!);
    expect(body).toContain("Hi there,");
    expect(body).not.toContain("Hi ,");
  });

  it("leaves last_name empty rather than substituting 'there' into it", async () => {
    await makeUser("u1", "x@example.com", { firstName: "Ada", lastName: null });
    await createCampaign(
      { category: "newsletter", subject: "S", body: "Hi {{first_name}} {{last_name}}!", idempotencyKey: "mt3" },
      ACTOR,
    );
    await drainNow();
    expect(decodedBody(sentRaw[0]!)).toContain("Hi Ada !");
    expect(decodedBody(sentRaw[0]!)).not.toContain("Ada There");
  });

  it("resolves the name as at SEND time, not as at fan-out", async () => {
    await makeUser("u1", "rename@example.com", { firstName: "Olduname" });
    await createCampaign(
      { category: "newsletter", subject: "S", body: "Hi {{first_name}},", idempotencyKey: "mt4" },
      ACTOR,
    );
    await client.exec(`UPDATE users SET first_name = 'Correctname' WHERE id = 'u1'`);
    await drainNow();

    expect(decodedBody(sentRaw[0]!)).toContain("Hi Correctname,");
    expect(decodedBody(sentRaw[0]!)).not.toContain("Olduname");
  });

  it("stores the TEMPLATE on the campaign, not one recipient's rendering", async () => {
    await makeUser("u1", "ada@example.com", { firstName: "Ada" });
    const created = await createCampaign(
      { category: "newsletter", subject: "S", body: "Hi {{first_name}},", idempotencyKey: "mt5" },
      ACTOR,
    );
    await drainNow();

    const row = (await client.query(`SELECT body FROM email_campaigns WHERE id = $1`, [
      created.campaignId,
    ])).rows[0] as any;
    expect(row.body).toBe("Hi {{first_name}},");
  });

  it("leaves an UNKNOWN tag verbatim, so a typo is visible instead of silently blank", async () => {
    await makeUser("u1", "x@example.com", { firstName: "Ada" });
    await createCampaign(
      { category: "newsletter", subject: "S", body: "Hi {{firstname}},", idempotencyKey: "mt6" },
      ACTOR,
    );
    await drainNow();
    expect(decodedBody(sentRaw[0]!)).toContain("{{firstname}}");
  });

  it("merges the SUBJECT too", async () => {
    await makeUser("u1", "x@example.com", { firstName: "Ada" });
    await createCampaign(
      { category: "newsletter", subject: "A gift for you, {{first_name}}", body: "Body", idempotencyKey: "mt7" },
      ACTOR,
    );
    await drainNow();
    expect(sentRaw[0]!).toMatch(/^Subject: .*A gift for you, Ada/m);
  });

  it("escapes a name containing markup, because substitution happens BEFORE escaping", async () => {
    await makeUser("u1", "x@example.com", { firstName: "<script>alert(1)</script>" });
    await createCampaign(
      { category: "newsletter", subject: "S", body: "Hi {{first_name}},", idempotencyKey: "mt8" },
      ACTOR,
    );
    await drainNow();

    const { html, text } = decodedParts(sentRaw[0]!);
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");

    expect(text).toContain("<script>");
  });
});

describe("the outbound message is a branded HTML email", () => {
  it("is multipart/alternative with the HTML part LAST, so clients render the HTML", async () => {
    await makeUser("u1", "u1@example.com", { firstName: "Ada" });
    await createCampaign(
      { category: "newsletter", subject: "Hello", body: "Body text", idempotencyKey: "html1" },
      ACTOR,
    );
    await drainNow();

    const raw = sentRaw[0]!;
    expect(raw).toMatch(/^Content-Type: multipart\/alternative; boundary="/m);

    const order = [...raw.matchAll(/Content-Type:\s*(text\/(?:plain|html))/g)].map((m) => m[1]);
    expect(order).toEqual(["text/plain", "text/html"]);
  });

  it("the HTML part is the full branded document, not a bare fragment", async () => {
    await makeUser("u1", "u1@example.com", { firstName: "Ada" });
    await createCampaign(
      { category: "newsletter", subject: "Your update", body: "Here is your update.", idempotencyKey: "html2" },
      ACTOR,
    );
    await drainNow();

    const html = decodedParts(sentRaw[0]!).html;
    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain('name="viewport"');
    expect(html).toMatch(/<table[^>]*width="100%"/);
    expect(html).toContain("max-width:600px");
    expect(html).toContain('<!--[if mso | IE]>');
    expect(html).toContain("@media only screen and (max-width:620px)");
    expect(html).toContain("#D0472F"); // the coral frame from email/theme.ts
    expect(html).toContain("Here is your update.");
  });

  it("still carries a plain-text alternative, which spam filters score against", async () => {
    await makeUser("u1", "u1@example.com", { firstName: "Ada" });
    await createCampaign(
      { category: "newsletter", subject: "S", body: "The message body.", idempotencyKey: "html3" },
      ACTOR,
    );
    await drainNow();

    const { text } = decodedParts(sentRaw[0]!);
    expect(text.trim().length).toBeGreaterThan(0);
    expect(text).toContain("The message body.");
  });

  it("declares UTF-8 on both parts, so a Naira sign is not mojibake", async () => {
    await makeUser("u1", "u1@example.com", { firstName: "Ada" });
    await createCampaign(
      { category: "newsletter", subject: "Fees", body: "Your balance is ₦12,500.", idempotencyKey: "html4" },
      ACTOR,
    );
    await drainNow();

    const raw = sentRaw[0]!;
    expect(raw).toMatch(/Content-Type: text\/plain; charset="UTF-8"/);
    expect(raw).toMatch(/Content-Type: text\/html; charset="UTF-8"/);
    expect(decodedParts(raw).html).toContain("₦12,500");
  });

  it("the preheader is a HIDDEN element, so it shows in the inbox list and not in the body", async () => {
    await makeUser("u1", "u1@example.com", { firstName: "Ada" });
    await createCampaign(
      {
        category: "newsletter",
        subject: "S",
        preheader: "A quick summary inside",
        body: "Body",
        idempotencyKey: "html5",
      },
      ACTOR,
    );
    await drainNow();

    const html = decodedParts(sentRaw[0]!).html;
    expect(html).toMatch(/display:none[^"]*A quick summary inside|A quick summary inside/);
    const hiddenBlock = html.match(/<div style="display:none[^"]*">([\s\S]{0,80})/)?.[1] ?? "";
    expect(hiddenBlock).toContain("A quick summary inside");
  });
});

describe("the preview line", () => {
  it("appears in the sent message when set", async () => {
    await makeUser("u1", "x@example.com", { firstName: "Ada" });
    await createCampaign(
      {
        category: "newsletter",
        subject: "Subject here",
        preheader: "The grey line beside the subject",
        body: "Body",
        idempotencyKey: "ph1",
      },
      ACTOR,
    );
    await drainNow();
    expect(decodedBody(sentRaw[0]!)).toContain("The grey line beside the subject");
  });

  it("is stored on the campaign and is optional", async () => {
    await makeUser("u1", "x@example.com");
    const withNone = await createCampaign(
      { category: "newsletter", subject: "S", body: "B", idempotencyKey: "ph2" },
      ACTOR,
    );
    const row = (await client.query(`SELECT preheader FROM email_campaigns WHERE id = $1`, [
      withNone.campaignId,
    ])).rows[0] as any;
    expect(row.preheader).toBeNull();
  });

  it("refuses a line break, which would break the hidden span it lives in", async () => {
    await makeUser("u1", "x@example.com");
    await expect(
      createCampaign(
        { category: "newsletter", subject: "S", preheader: "one\ntwo", body: "B", idempotencyKey: "ph3" },
        ACTOR,
      ),
    ).rejects.toThrow(/preview line cannot contain line breaks/i);
  });
});

describe("suspended is its own bucket, separate from closed", () => {
  it("counts a suspended account separately and excludes it", async () => {
    await makeUser("ok", "ok@example.com");
    await makeUser("susp", "susp@example.com", { suspended: true });
    await makeUser("closed", "closed@example.com");
    await client.exec(`UPDATE users SET deletion_state = 'ELIGIBLE_FOR_ERASURE' WHERE id = 'closed'`);

    const audience = await resolveEmailAudience("newsletter", { withIds: true });
    expect(audience.recipientCount).toBe(1);
    expect(audience.recipients[0]!.userId).toBe("ok");
    expect(audience.breakdown.suspendedAccount).toBe(1);
    expect(audience.breakdown.closedAccount).toBe(1);
  });

  it("a suspended account is excluded from REQUIRED categories too", async () => {
    await makeUser("susp", "susp@example.com", { suspended: true });
    const audience = await resolveEmailAudience("account_security");
    expect(audience.recipientCount).toBe(0);
    expect(audience.breakdown.suspendedAccount).toBe(1);
  });

  it("all five buckets still sum to matched", async () => {
    await makeUser("ok", "ok@example.com");
    await makeUser("optout", "optout@example.com");
    await makeUser("bounced", "bounced@example.com");
    await makeUser("unverified", "unverified@example.com", { verified: false });
    await makeUser("susp", "susp@example.com", { suspended: true });
    await makeUser("closed", "closed@example.com");
    await client.exec(`UPDATE users SET deletion_state = 'ELIGIBLE_FOR_ERASURE' WHERE id = 'closed'`);
    await setEmailPreference("optout", "newsletter", false);
    await suppressAddress("bounced@example.com", "bounce", null);

    const audience = await resolveEmailAudience("newsletter");
    expect(audience.recipientCount + excludedTotal(audience.breakdown)).toBe(audience.matched);
  });
});

describe("campaign detail", () => {
  it("reports one delivery record per recipient with the provider's message id", async () => {
    for (let i = 1; i <= 3; i++) await makeUser(`u${i}`, `u${i}@example.com`);
    const created = await createCampaign(
      { category: "newsletter", subject: "S", body: "B", idempotencyKey: "cd1" },
      ACTOR,
    );
    await drainNow();

    const detail = (await campaignDetail(created.campaignId))!;
    expect(detail.recordCount).toBe(3);
    expect(detail.records).toHaveLength(3);
    for (const r of detail.records) {
      expect(r.status).toBe("sent");
      expect(r.providerMessageId).toMatch(/^ses-/);
    }
    expect(detail.observed.sent).toBe(3);
  });

  it("counts from the send rows, so a drifted counter would be visible rather than hidden", async () => {
    await makeUser("u1", "u1@example.com");
    const created = await createCampaign(
      { category: "newsletter", subject: "S", body: "B", idempotencyKey: "cd2" },
      ACTOR,
    );
    await drainNow();

    await client.exec(`UPDATE email_campaigns SET sent_count = 999`);

    const detail = (await campaignDetail(created.campaignId))!;
    expect(detail.observed.sent).toBe(1);
    expect(detail.campaign.sentCount).toBe(999);
  });

  it("records a skipped recipient with its reason", async () => {
    await makeUser("u1", "u1@example.com");
    await createCampaign(
      { category: "newsletter", subject: "S", body: "B", idempotencyKey: "cd3" },
      ACTOR,
    );
    await suppressAddress("u1@example.com", "bounce", "550");
    await drainNow();

    const rows = (await client.query(`SELECT id FROM email_campaigns`)).rows[0] as any;
    const detail = (await campaignDetail(rows.id))!;
    expect(detail.observed.skipped).toBe(1);
    expect(detail.records[0]!.status).toBe("suppressed");
    expect(String(detail.records[0]!.skipReason)).toMatch(/bounce/i);
  });

  it("returns null for a campaign that does not exist", async () => {
    expect(await campaignDetail(999_999)).toBeNull();
  });
});

describe("sample recipients", () => {
  it("only ever names people the campaign would actually reach", async () => {
    await makeUser("ok1", "ok1@example.com");
    await makeUser("ok2", "ok2@example.com");
    await makeUser("optout", "optout@example.com");
    await makeUser("bounced", "bounced@example.com");
    await setEmailPreference("optout", "newsletter", false);
    await suppressAddress("bounced@example.com", "bounce", null);

    const sample = await sampleRecipients("newsletter", 5);
    const ids = sample.map((s) => s.userId);
    expect(ids).toContain("ok1");
    expect(ids).toContain("ok2");
    expect(ids).not.toContain("optout");
    expect(ids).not.toContain("bounced");
  });

  it("is a subset of the resolver's recipients, and is capped", async () => {
    for (let i = 1; i <= 12; i++) await makeUser(`u${i}`, `u${i}@example.com`);
    const audience = await resolveEmailAudience("newsletter", { withIds: true });
    const allowed = new Set(audience.recipients.map((r) => r.userId));

    const sample = await sampleRecipients("newsletter", 5);
    expect(sample).toHaveLength(5);
    for (const s of sample) expect(allowed.has(s.userId)).toBe(true);
  });
});

describe("the Subscribers screen agrees with the audience resolver", () => {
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

    const people = await searchSubscribers("example.com", 200);
    const fromScreen = new Set(
      people
        .filter((p) => p.categories.find((c) => c.category === "newsletter")?.receives)
        .map((p) => p.userId),
    );

    expect([...fromScreen].sort()).toEqual([...fromResolver].sort());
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
    expect(audience.breakdown.noVerifiedAddress).toBe(1 + ADMIN_ROW);
    expect(audience.breakdown.closedAccount).toBe(1);
    expect(audience.breakdown.suspendedAccount).toBe(0);

    expect(audience.recipientCount + excludedTotal(audience.breakdown)).toBe(audience.matched);
  });

  it("each excluded account lands in exactly ONE bucket even when several reasons apply", async () => {
    await makeUser("triple", "triple@example.com", { verified: false });
    await suppressAddress("triple@example.com", "bounce", null);
    await setEmailPreference("triple", "newsletter", false);

    const audience = await resolveEmailAudience("newsletter");
    expect(audience.matched).toBe(1 + ADMIN_ROW);
    expect(excludedTotal(audience.breakdown)).toBe(1 + ADMIN_ROW);
    expect(audience.breakdown.noVerifiedAddress).toBe(1 + ADMIN_ROW);
    expect(audience.breakdown.suppressed.total).toBe(0);
    expect(audience.breakdown.optedOut).toBe(0);
  });
});
