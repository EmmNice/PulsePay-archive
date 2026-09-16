/**
 * THE 9PSB UPGRADE NOTIFICATION, OVER A REAL HTTP SOCKET.
 * ═════════════════════════════════════════════════════════════════════════════
 *
 * 9PSB told us "upgrade notifications are failing. Please fix on your end." Answering that
 * needs a test of the thing they actually do: an HTTP request from outside, through every
 * piece of middleware, to a database row and a response body they will parse.
 *
 * ## Why the existing suite could not have caught this
 *
 * `tier2-lifecycle.integration.test.ts` is a good test of the promotion LOGIC — it uses a
 * real database and pins every outcome branch — but it calls `handleInboundWebhook(req, res)`
 * with hand-built `req`/`res` objects. That skips the entire HTTP layer: no rate limiter, no
 * IP allowlist, no body parser, no real `Authorization` header parsing, no socket. Two of the
 * three defects this file was written to prove are invisible from there, because they live
 * in middleware that a fake `req` never passes through.
 *
 * So this mounts a real Express app in the SAME middleware order as `app.ts`, listens on a
 * real port, and drives it with `fetch`. What is real: the socket, the JSON body parser, the
 * rate limiters, the IP allowlist, Basic auth, event classification, the receipt and mutex
 * rows, the queue row, the promotion write, and the exact ack bytes. What is stubbed: only
 * 9PSB's own answer to `upgrade_status`, because we cannot call their API from here.
 *
 * ## The three defects pinned here
 *
 *  1. **Provider deliveries were sharing the customer rate budget.** `generalApiLimiter` is
 *     mounted on all of `/api/` at 120/minute per IP. 9PSB deliver from at most three egress
 *     addresses and retry each event up to ten times, so a batch of approvals is answered
 *     `429` — which from their side is a failed notification, and which leaves NO trace on
 *     our side because the limiter answers before the handler runs.
 *
 *  2. **An upgrade delivery left no receipt row.** `earlyRef` was built only from inflow
 *     reference fields; an upgrade body has none, so the insert was skipped entirely and a
 *     delivery rejected at the door was invisible in `webhook_logs`. We then told 9PSB "we
 *     have never received one" on the strength of that table.
 *
 *  3. **Shape drift was acked 200 and dropped.** An upgrade payload we cannot classify
 *     carries no amount, so it was classified `ignored` and answered with our success
 *     envelope. 9PSB record it delivered and never retry.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

/** The credential 9PSB are given. Set before any module reads it — `security.ts` caches at load. */
process.env.PSB_WEBHOOK_USERNAME = "pulsepay-psb-webhook";
process.env.PSB_WEBHOOK_PASSWORD = "correct-horse-battery-staple";

const schema = await import("@workspace/db");
const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

/*
 * The rate-limit store is Postgres-backed in production. In-memory here, because what is
 * under test is whether the WEBHOOK PATH IS EXEMPT from the general budget — not the store.
 */
vi.mock("../rateLimitStore.js", () => ({ sharedRateLimitStore: () => undefined }));

/** Only 9PSB's `upgrade_status` answer is replaced; every other export stays real. */
const stub = vi.hoisted(() => ({ statusResponse: null as unknown }));
vi.mock("../psb-waas", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, upgradeStatus: async () => stub.statusResponse };
});

/*
 * ── COMPLIANCE IS DELIBERATELY NOT MOCKED ────────────────────────────────────
 *
 * There used to be `vi.mock("../compliance/risk", …)` here. That path does not exist —
 * `applyComplianceRisk` lives in `../compliance` — so the mock was inert, the real function ran
 * against a `users` table with no `risk_rating` column, and every run of this file logged
 *
 *     [Compliance] applyComplianceRisk error: DrizzleQueryError: Failed query: select "kyc_tier", …
 *
 * once per upgrade. `applyComplianceRisk` swallows its own errors, so nothing failed and the noise
 * looked like part of the scenery. The cost was real though: the risk re-rating on the upgrade path
 * had no coverage at all, on a file whose whole purpose is proving that path end to end.
 *
 * So the column is in the DDL and the function is left real. It is a pure database read-and-write with
 * no provider call, which is exactly the kind of thing this harness exists to exercise rather than
 * stub. See "the upgrade re-rates the customer's risk" below.
 *
 * The card KYC sync IS stubbed, because it calls an issuer. Both of its entry points are, not just the
 * enqueue: the approval path also calls `retryCardKycNow`, and a partial mock would make that
 * `undefined(...)`, which `applyAccountUpgrade` catches and logs. The upgrade would still pass every
 * assertion here while the card sync silently stopped happening.
 */
vi.mock("../cards/kycSync", () => ({
  enqueueCardKycSync: async () => {},
  retryCardKycNow: async () => {},
  reviveSkippedCardKycSync: async () => 0,
}));

const { handleInboundWebhook } = await import("../webhooks/handleInboundWebhook.js");
const { PsbInboundWebhook } = await import("../webhooks/PsbInboundWebhook.js");
const { generalApiLimiter, webhookLimiter, webhookIpAllowlist } = await import("../security.js");

const ACCOUNT = "1100090121";
const USER_ID = "tier2-user-0000-0000-0000-00000001";

/** Captured verbatim from the 9PSB sandbox — see the docblocks in PsbInboundWebhook. */
const STATUS_COMPLETED = {
  status: "SUCCESS",
  message: "Status request successful",
  data: { message: "Completed", status: "Successful" },
};
const STATUS_PENDING = {
  status: "SUCCESS",
  message: "Status request successful",
  data: { message: "Pending", status: "Successful" },
};

/**
 * The tables the upgrade path touches, with the column names drizzle expects.
 *
 * Hand-written rather than run through the app's migrations because those need a real server
 * and bring in the whole schema; these five are what `handleInboundWebhook` and
 * `applyAccountUpgrade` actually read and write.
 */
const DDL = `
  CREATE TABLE users (
    id varchar PRIMARY KEY,
    email text,
    first_name text,
    last_name text,
    kyc_tier integer NOT NULL DEFAULT 0,
    bvn_verified boolean NOT NULL DEFAULT false,
    nin_verified boolean NOT NULL DEFAULT false,
    identity_status text,
    kyc_rejection_reason text,
    identity_pending_since timestamp,
    -- Read and written by applyComplianceRisk, which is deliberately left unmocked. Its absence was
    -- what turned that call into a logged error on every upgrade.
    risk_rating text,
    created_at timestamp DEFAULT now(),
    updated_at timestamp DEFAULT now()
  );
  CREATE TABLE virtual_accounts (
    id serial PRIMARY KEY,
    user_id varchar NOT NULL,
    account_reference text NOT NULL UNIQUE,
    account_name text NOT NULL,
    account_number text NOT NULL,
    bank_name text NOT NULL,
    bank_code text,
    provider text NOT NULL DEFAULT 'legacy',
    provider_tier text,
    is_active boolean NOT NULL DEFAULT true,
    created_at timestamp DEFAULT now()
  );
  CREATE TABLE webhook_logs (
    id serial PRIMARY KEY,
    provider text NOT NULL,
    event_ref text NOT NULL,
    event_type text,
    status text NOT NULL DEFAULT 'processed',
    processed_at timestamp NOT NULL DEFAULT now()
  );
  CREATE UNIQUE INDEX webhook_logs_provider_event_ref_idx ON webhook_logs (provider, event_ref);
  CREATE TABLE webhook_queue (
    id serial PRIMARY KEY,
    provider text NOT NULL,
    payload text NOT NULL,
    headers text,
    status text NOT NULL DEFAULT 'pending',
    attempts integer NOT NULL DEFAULT 0,
    last_error text,
    processed_at timestamp,
    created_at timestamp DEFAULT now()
  );
  CREATE TABLE security_events (
    id serial PRIMARY KEY,
    type text NOT NULL,
    severity text NOT NULL DEFAULT 'low',
    user_id varchar,
    ip_address text,
    endpoint text,
    details text,
    created_at timestamp DEFAULT now(),
    acknowledged_at timestamp,
    acknowledged_by varchar,
    acknowledged_note text
  );
  -- The email queue, so the customer notice is asserted against a real row.
  --
  -- queueEmail logs and swallows its own INSERT failures by design, so omitting this table would not
  -- fail anything -- it would just make the approval email quietly not happen, which is the exact
  -- defect being pinned. campaign_send_id is nullable and must be present for the same reason.
  CREATE TABLE email_outbox (
    id serial PRIMARY KEY,
    dedupe_key text NOT NULL UNIQUE,
    user_id varchar,
    to_address text NOT NULL,
    subject text NOT NULL,
    html text NOT NULL,
    text_body text,
    from_address text,
    reply_to text,
    category varchar(48) NOT NULL,
    status varchar(16) NOT NULL DEFAULT 'pending',
    attempts integer NOT NULL DEFAULT 0,
    next_attempt_at timestamp NOT NULL DEFAULT now(),
    last_error text,
    provider_message_id text,
    sent_at timestamp,
    claimed_at timestamp,
    campaign_send_id integer,
    created_at timestamp NOT NULL DEFAULT now()
  );
`;

let server: Server;
let base: string;

/**
 * A real Express app in `app.ts`'s middleware order.
 *
 * The order is the point. `webhookLimiter` then `generalApiLimiter` then the route with
 * `webhookIpAllowlist` — matching app.ts:620 and routes.ts:11845 — because a request that
 * dies in the limiter never reaches the handler, and that is precisely the failure being
 * pinned.
 */
function buildApp() {
  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json({ limit: "512kb" }));
  app.use("/api/webhooks/", webhookLimiter);
  app.use("/api/", generalApiLimiter);

  app.get("/api/webhooks/:provider/ping", (req, res) => {
    res.json({ ok: true, provider: req.params.provider, server: "pulsepay" });
  });

  app.post("/api/webhooks/:provider", webhookIpAllowlist, async (req: any, res) => {
    const provider = new PsbInboundWebhook();
    if (!provider.enabled) {
      res.status(503).json({ success: false, message: "Webhook provider not configured" });
      return;
    }
    await handleInboundWebhook(provider, req, res);
  });
  return app;
}

/** POST an upgrade notification the way 9PSB would. */
async function deliver(
  body: unknown,
  opts: { user?: string; pass?: string; auth?: boolean; event?: string | null } = {},
) {
  const user = opts.user ?? process.env.PSB_WEBHOOK_USERNAME!;
  const pass = opts.pass ?? process.env.PSB_WEBHOOK_PASSWORD!;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.auth !== false) {
    headers.authorization = `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
  }
  const query = opts.event === null ? "" : `?event=${opts.event ?? "account-upgrade"}`;
  const res = await fetch(`${base}/api/webhooks/psb${query}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON body is itself a finding */
  }
  return { status: res.status, text, json };
}

/** Let the post-ack `setImmediate` pipeline finish before asserting on the database. */
const settle = () => new Promise((r) => setTimeout(r, 60));

async function rows(table: string): Promise<any[]> {
  const r = await client.query(`SELECT * FROM ${table} ORDER BY id`);
  return r.rows as any[];
}

async function userRow(): Promise<any> {
  const r = await client.query(`SELECT * FROM users WHERE id = $1`, [USER_ID]);
  return (r.rows as any[])[0];
}

beforeAll(async () => {
  await client.exec(DDL);
  const app = buildApp();
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(async () => {
  delete process.env.WEBHOOK_IP_ALLOWLIST_ENABLED;
  delete process.env.WEBHOOK_ALLOWED_IPS;
  stub.statusResponse = STATUS_COMPLETED;
  await client.exec(`
    TRUNCATE webhook_logs RESTART IDENTITY;
    TRUNCATE webhook_queue RESTART IDENTITY;
    TRUNCATE security_events RESTART IDENTITY;
    TRUNCATE email_outbox RESTART IDENTITY;
    DELETE FROM virtual_accounts;
    DELETE FROM users;
  `);
  /*
   * `MEDIUM` is the rating this customer genuinely carries before the upgrade: BVN verified, no NIN,
   * below tier 2. Seeding the real starting value is what lets the assertion below mean something —
   * seeding `LOW` would make a no-op indistinguishable from a correct re-rating.
   */
  await client.query(
    `INSERT INTO users (id, email, first_name, last_name, kyc_tier, bvn_verified, identity_status,
                        identity_pending_since, risk_rating)
     VALUES ($1, 'tier2@example.com', 'Ada', 'Obi', 1, true, 'PENDING', now(), 'MEDIUM')`,
    [USER_ID],
  );
  await client.query(
    `INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number,
                                   bank_name, provider, is_active)
     VALUES ($1, $2, 'Ada Obi', $3, '9 Payment Service Bank', 'psb', true)`,
    [USER_ID, `ref-${ACCOUNT}`, ACCOUNT],
  );
});

// ═════════════════════════════════════════════════════════════════════════════
// The happy path, proven end to end
// ═════════════════════════════════════════════════════════════════════════════

describe("the complete path: request → auth → processing → database → acknowledgement", () => {
  it("accepts 9PSB's confirmed approval body and promotes the customer to Tier 2", async () => {
    const res = await deliver({
      accountNumber: ACCOUNT,
      status: "Completed",
      message: "Account upgraded to tierX",
    });

    // ── Acknowledgement, byte for byte ─────────────────────────────────────
    //
    // 9PSB stated "this is what we are expecting from you". A deviation — including
    // upper-casing `status` — makes them treat the delivery as failed and retry ten times.
    expect(res.status).toBe(200);
    expect(res.json).toEqual({
      success: true,
      status: "success",
      code: "00",
      message: "Acknowledged",
    });

    await settle();

    // ── The database actually changed ──────────────────────────────────────
    const u = await userRow();
    expect(u.kyc_tier).toBe(2);
    expect(u.identity_status).toBe("VERIFIED");
    expect(u.nin_verified).toBe(true);
    expect(u.identity_pending_since).toBeNull();
    expect(u.kyc_rejection_reason).toBeNull();

    // ── And left the audit trail behind it ─────────────────────────────────
    const logs = await rows("webhook_logs");
    expect(logs.find((l) => l.event_ref === `receipt_upgrade:${ACCOUNT}:Completed`)?.status).toBe(
      "auth_ok",
    );
    const mutex = logs.find((l) => l.event_ref === `upgrade:${ACCOUNT}:Completed`);
    expect(mutex?.event_type).toBe("account_upgrade");
    expect(mutex?.status).toBe("processed");

    const queue = await rows("webhook_queue");
    expect(queue).toHaveLength(1);
    expect(queue[0]!.status).toBe("done");
    // The Basic credential must never be persisted.
    expect(queue[0]!.headers).not.toContain(process.env.PSB_WEBHOOK_PASSWORD);
  });

  it("records a decline without granting a tier", async () => {
    stub.statusResponse = {
      status: "SUCCESS",
      message: "Status request successful",
      data: { message: "Declined", status: "Successful" },
    };
    const res = await deliver({
      accountNumber: ACCOUNT,
      status: "Declined",
      message: "Reason for the decline....",
    });
    expect(res.status).toBe(200);
    await settle();

    const u = await userRow();
    expect(u.kyc_tier).toBe(1);
    expect(u.identity_status).toBe("FAILED");
    expect(u.kyc_rejection_reason).toBe("Reason for the decline....");
  });

  it("works when 9PSB post to the bare URL with no ?event hint", async () => {
    /*
     * Their integration guide asks for a SINGLE webhook URL and lists the payload types to
     * listen for, with no event parameter in any sample. Classification is therefore
     * shape-first; keying off the query param alone would drop every real delivery.
     */
    const res = await deliver(
      { accountNumber: ACCOUNT, status: "Completed", message: "Account upgraded to tierX" },
      { event: null },
    );
    expect(res.status).toBe(200);
    await settle();
    expect((await userRow()).kyc_tier).toBe(2);
  });

  it("is idempotent across the retries 9PSB send", async () => {
    const body = {
      accountNumber: ACCOUNT,
      status: "Completed",
      message: "Account upgraded to tierX",
    };
    for (let i = 0; i < 5; i += 1) {
      const res = await deliver(body);
      expect(res.status).toBe(200);
      expect(res.json.code).toBe("00");
    }
    await settle();

    expect((await userRow()).kyc_tier).toBe(2);
    // One mutex row, so four of the five deliveries were recognised as replays.
    const logs = await rows("webhook_logs");
    expect(logs.filter((l) => l.event_ref === `upgrade:${ACCOUNT}:Completed`)).toHaveLength(1);
    expect(await rows("webhook_queue")).toHaveLength(1);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// The compliance re-rating, which had no coverage because its mock was inert
// ═════════════════════════════════════════════════════════════════════════════

/**
 * An approved upgrade must re-derive the customer's risk rating.
 *
 * `applyAccountUpgrade` explains why in its own comment: "without this a freshly upgraded customer
 * keeps the MEDIUM rating that 'no NIN and below Tier 2' gave them, which feeds the fraud engine's
 * RISK_RATING_HIGH signal." So a customer 9PSB has just verified would go on being treated as elevated
 * risk by the fraud engine, on the strength of a fact that stopped being true.
 *
 * Untested until now, because the mock meant to stub this named a module that does not exist. The
 * function therefore ran for real against a table with no `risk_rating` column, failed, swallowed its
 * own error, and logged once per upgrade. Nothing asserted the outcome either way.
 */
describe("the upgrade re-rates the customer's risk", () => {
  it("moves an approved customer from MEDIUM to LOW", async () => {
    expect((await userRow()).risk_rating).toBe("MEDIUM");

    await deliver({ accountNumber: ACCOUNT, status: "Completed", message: "Account upgraded to tierX" });
    await settle();

    /*
     * LOW because the upgrade set BOTH inputs the calculator cares about: `nin_verified` true and
     * `kyc_tier` 2. Either one alone would leave it at MEDIUM, so this also pins that the upgrade
     * writes both before re-rating rather than after.
     */
    const u = await userRow();
    expect(u.nin_verified).toBe(true);
    expect(u.kyc_tier).toBe(2);
    expect(u.risk_rating).toBe("LOW");
  });

  it("leaves a declined customer's rating alone", async () => {
    /*
     * The re-rating sits inside `if (approved)`. A decline changes none of the calculator's inputs, so
     * running it would be harmless — but not running it is the honest shape, and a decline that
     * silently improved somebody's risk rating would be worse than harmless.
     */
    stub.statusResponse = {
      status: "SUCCESS",
      message: "Status request successful",
      data: { message: "Declined", status: "Successful" },
    };
    await deliver({ accountNumber: ACCOUNT, status: "Declined", message: "Blurred document" });
    await settle();

    expect((await userRow()).risk_rating).toBe("MEDIUM");
  });

  it("never lifts a BLOCKED customer, however good their new tier is", async () => {
    /*
     * The one rule in `applyComplianceRisk` that protects the platform rather than the customer:
     * "never auto-downgrade a blocked user". A blocked account passing tier 2 must stay blocked, or a
     * fraudster's route back in is to complete their KYC.
     */
    await client.query(`UPDATE users SET risk_rating = 'BLOCKED' WHERE id = $1`, [USER_ID]);

    await deliver({ accountNumber: ACCOUNT, status: "Completed", message: "Account upgraded to tierX" });
    await settle();

    const u = await userRow();
    expect(u.kyc_tier).toBe(2); // the tier is still granted — they earned it
    expect(u.risk_rating).toBe("BLOCKED"); // but the block is not lifted by it
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// DEFECT 4 — the customer was never told
// ═════════════════════════════════════════════════════════════════════════════

/**
 * "I was upgraded, why didn't I receive an email?" — reported by a customer, and correct.
 *
 * The tier-upgrade emails have existed all along and were wired ONLY to the synchronous KYC routes,
 * the ones where 9PSB decide inside the request. Every upgrade that came back `PENDING` and was later
 * approved by THIS webhook — or by the hourly reconciler, which applies its outcomes through the same
 * `applyAccountUpgrade` — therefore completed in silence. The customer's last word on their own
 * verification was "under review", indefinitely, while their limits had already gone up.
 *
 * Production `email_outbox` proved it rather than suggested it: `kyc_submitted` rows existed and there
 * was no approval category at all.
 *
 * Asserted here rather than at the two callers because that is where the fix lives. Hooking the
 * webhook and the reconciler separately is what let them drift in the first place.
 */
describe("the customer is told when an asynchronous upgrade is approved", () => {
  const outbox = () =>
    client
      .query<{ dedupe_key: string; category: string; subject: string; to_address: string; user_id: string; html: string }>(
        "SELECT dedupe_key, category, subject, to_address, user_id, html FROM email_outbox ORDER BY id",
      )
      .then((r) => r.rows);

  it("queues the Tier 2 notice on approval", async () => {
    await deliver({ accountNumber: ACCOUNT, status: "Completed", message: "Account upgraded to tierX" });
    await settle();

    const mail = await outbox();
    expect(mail).toHaveLength(1);
    expect(mail[0]!.category).toBe("kyc_upgrade_approved");
    expect(mail[0]!.to_address).toBe("tier2@example.com");
    expect(mail[0]!.user_id).toBe(USER_ID);
    expect(mail[0]!.subject).toContain("Tier 2");
    // Addressed to the customer by name, from the same row the tier was granted on.
    expect(mail[0]!.html).toContain("Ada");
  });

  it("sends ONE email across the retries 9PSB send", async () => {
    /*
     * The dedupe key is user + granted tier, not a timestamp. 9PSB retry an event up to ten times and
     * the reconciler can pass over the same customer while a delivery is in flight; the tier
     * promotion is idempotent through `GREATEST`, and this has to be too, or a customer is
     * congratulated five times for one upgrade.
     */
    const body = { accountNumber: ACCOUNT, status: "Completed", message: "Account upgraded to tierX" };
    for (let i = 0; i < 5; i += 1) await deliver(body);
    await settle();

    const mail = await outbox();
    expect(mail).toHaveLength(1);
    expect(mail[0]!.dedupe_key).toBe(`kyc-upgrade-approved:${USER_ID}:2`);
  });

  it("says nothing when the upgrade was declined", async () => {
    /*
     * A decline is not a milestone to announce here. The customer is told through the KYC screen and
     * `kyc_rejection_reason`; queueing a congratulation — or any mail keyed on this event — would be
     * either wrong or duplicated.
     */
    stub.statusResponse = {
      status: "SUCCESS",
      message: "Status request successful",
      data: { message: "Declined", status: "Successful" },
    };
    await deliver({ accountNumber: ACCOUNT, status: "Declined", message: "Blurred document" });
    await settle();

    expect(await outbox()).toHaveLength(0);
  });

  it("says nothing while 9PSB's own status API still says Pending", async () => {
    // No tier was granted, so there is nothing to announce. The email must follow the grant, not the delivery.
    stub.statusResponse = STATUS_PENDING;
    await deliver({ accountNumber: ACCOUNT, status: "Completed", message: "Account upgraded to tierX" });
    await settle();

    expect((await userRow()).kyc_tier).toBe(1);
    expect(await outbox()).toHaveLength(0);
  });

  it("names Tier 3 when 9PSB grant Tier 3", async () => {
    /*
     * `grantedTier` is read from the message rather than assumed to be 2 — 9PSB state the tier they
     * granted and can grant 3 — so the subject and the dedupe key follow it. A tier-3 customer told
     * "Tier 2 unlocked" would be a smaller version of the same silence.
     */
    await client.query(`UPDATE users SET kyc_tier = 2 WHERE id = $1`, [USER_ID]);
    await deliver({ accountNumber: ACCOUNT, status: "Completed", message: "Account upgraded to tier3" });
    await settle();

    const mail = await outbox();
    expect(mail).toHaveLength(1);
    expect(mail[0]!.dedupe_key).toBe(`kyc-upgrade-approved:${USER_ID}:3`);
    expect(mail[0]!.subject).toContain("Tier 3");
  });

  it("queues nothing, and complains about nothing, for a customer with no email address", async () => {
    /*
     * A customer with no address on file is a normal state, not a fault, and the upgrade must proceed
     * in silence rather than log an error on every one of them.
     *
     * ## Honest note on what this does and does not pin
     *
     * There are TWO guards on this path — `if (recipient?.email)` at the call site and `queueEmail`'s
     * own "a missing recipient is refused rather than queued" — and this test cannot distinguish them.
     * Removing the call-site one is not detectable from here, because the outbox already declines a
     * recipientless row quietly and returns `{ error: "no recipient" }` without logging.
     *
     * Recorded rather than papered over. The call-site guard stays because it also avoids rendering an
     * email nobody can receive, and because "do not mail a customer we have no address for" belongs
     * where the decision is, not only inside the queue. What this test pins is the OUTCOME the customer
     * experiences — tier granted, no mail, no error noise — which is the part that must not change
     * whichever guard is doing the work.
     */
    const errors: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    });
    try {
      await client.query(`UPDATE users SET email = NULL WHERE id = $1`, [USER_ID]);
      await deliver({ accountNumber: ACCOUNT, status: "Completed", message: "Account upgraded to tierX" });
      await settle();

      expect((await userRow()).kyc_tier).toBe(2);
      expect(await outbox()).toHaveLength(0);
      expect(errors.filter((e) => e.includes("[email:outbox]"))).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it("still grants the tier when the email cannot be queued", async () => {
    /*
     * The ordering rule for this whole function: a notification must never be able to fail an upgrade
     * the customer has earned. Simulated by removing the table the queue writes to, which is as
     * total a failure as the outbox can have.
     */
    await client.exec("ALTER TABLE email_outbox RENAME TO email_outbox_hidden;");
    try {
      const res = await deliver({
        accountNumber: ACCOUNT,
        status: "Completed",
        message: "Account upgraded to tierX",
      });
      expect(res.status).toBe(200);
      await settle();
      expect((await userRow()).kyc_tier).toBe(2);
      expect((await userRow()).identity_status).toBe("VERIFIED");
    } finally {
      await client.exec("ALTER TABLE email_outbox_hidden RENAME TO email_outbox;");
    }
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// DEFECT 1 — provider deliveries were sharing the customer rate budget
// ═════════════════════════════════════════════════════════════════════════════

describe("the rate limiter no longer answers 9PSB with 429", () => {
  it("accepts a burst far beyond the 120/min customer budget", async () => {
    /*
     * 200 deliveries from one IP. Under the old configuration — `generalApiLimiter` mounted
     * on all of `/api/` with no webhook exemption — everything past the 120th is answered
     * `429`, and 9PSB give up after ten attempts.
     *
     * Distinct account numbers so this measures the LIMITER and not the idempotency mutex.
     */
    const results = await Promise.all(
      Array.from({ length: 200 }, (_, i) =>
        deliver({ accountNumber: `11000${String(i).padStart(5, "0")}`, status: "Pending" }),
      ),
    );

    const rateLimited = results.filter((r) => r.status === 429);
    expect(rateLimited).toHaveLength(0);
    expect(results.every((r) => r.status === 200)).toBe(true);
  });

  it("still rate-limits ordinary API traffic, so the exemption is scoped", async () => {
    /*
     * The exemption must not have removed the control. A non-webhook `/api/` path shares the
     * 120/minute budget and must still be cut off — otherwise this "fix" would have disabled
     * rate limiting for the whole API.
     */
    const app = express();
    app.set("trust proxy", 1);
    app.use("/api/", generalApiLimiter);
    app.get("/api/ordinary", (_req, res) => res.json({ ok: true }));
    const srv = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const addr = srv.address();
    const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/api/ordinary`;

    let sawLimit = false;
    for (let i = 0; i < 200; i += 1) {
      const r = await fetch(url);
      if (r.status === 429) {
        sawLimit = true;
        break;
      }
    }
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    expect(sawLimit).toBe(true);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// DEFECT 2 — a rejected upgrade delivery left no trace
// ═════════════════════════════════════════════════════════════════════════════

describe("a rejected delivery is now visible in webhook_logs", () => {
  it("returns 401 and RECORDS the rejection when the credential is wrong", async () => {
    const res = await deliver(
      { accountNumber: ACCOUNT, status: "Completed", message: "Account upgraded to tierX" },
      { pass: "wrong-password" },
    );

    expect(res.status).toBe(401);
    expect(res.json).toEqual({ success: false, message: "Unauthorized" });

    /*
     * The row that did not exist before. Without it, a credential mismatch left ONLY a
     * security event, `webhook_logs` stayed empty of anything upgrade-shaped, and we
     * concluded — and told 9PSB — that no upgrade notification had ever arrived. That
     * conclusion was drawn from a table which could not have recorded one.
     */
    const logs = await rows("webhook_logs");
    const receipt = logs.find((l) => l.event_ref === `receipt_upgrade:${ACCOUNT}:Completed`);
    expect(receipt).toBeDefined();
    expect(receipt!.status).toBe("rejected_bad_auth");

    // Nothing was promoted, and the failure is on the security trail too.
    expect((await userRow()).kyc_tier).toBe(1);
    const events = await rows("security_events");
    expect(events.some((e) => e.type === "webhook_signature_fail")).toBe(true);
  });

  it("returns 401 when no Authorization header is sent at all", async () => {
    const res = await deliver({ accountNumber: ACCOUNT, status: "Completed" }, { auth: false });
    expect(res.status).toBe(401);
    expect((await rows("webhook_logs"))[0]!.status).toBe("rejected_bad_auth");
  });

  it("records a receipt even for a shape carrying no recognisable reference", async () => {
    // The digest fallback: an unknown shape is recorded once rather than not at all.
    const res = await deliver({ somethingNew: true, nested: { a: 1 } });
    expect(res.status).toBe(200);
    const logs = await rows("webhook_logs");
    expect(logs[0]!.event_ref).toMatch(/^receipt_nokey:[0-9a-f]{32}$/);
    expect(logs[0]!.status).toBe("auth_ok");
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// DEFECT 3 — shape drift was acked 200 and silently dropped
// ═════════════════════════════════════════════════════════════════════════════

describe("payload shape tolerance", () => {
  it("reads an upgrade wrapped in a data envelope", async () => {
    const res = await deliver({
      event: "account-upgrade",
      data: { accountNumber: ACCOUNT, status: "Completed", message: "Account upgraded to tierX" },
    });
    expect(res.status).toBe(200);
    await settle();
    expect((await userRow()).kyc_tier).toBe(2);
  });

  it("reads snake_case account_number and upgrade_status", async () => {
    const res = await deliver({
      account_number: ACCOUNT,
      upgrade_status: "Completed",
      message: "Account upgraded to tierX",
    });
    expect(res.status).toBe(200);
    await settle();
    expect((await userRow()).kyc_tier).toBe(2);
  });

  it("accepts a numeric accountNumber", async () => {
    // JSON permits it unquoted, and their samples quote it — so both must work.
    const res = await deliver({
      accountNumber: Number(ACCOUNT),
      status: "Completed",
      message: "Account upgraded to tierX",
    });
    expect(res.status).toBe(200);
    await settle();
    expect((await userRow()).kyc_tier).toBe(2);
  });

  it("ALARMS instead of silently dropping an upgrade-shaped body it cannot read", async () => {
    /*
     * An account number with no status. Before, this was `ignored` → 200 + our success
     * envelope → 9PSB record it delivered and never retry → the customer is stranded and
     * nothing anywhere says so.
     *
     * It is still acked 200, deliberately: a shape that will not parse now will not parse on
     * the tenth retry either, so refusing would trade a silent loss for a retry storm that
     * still loses the outcome. What changes is that it is now LOUD.
     */
    const res = await deliver({ accountNumber: ACCOUNT, tierGranted: 2 });
    expect(res.status).toBe(200);
    await settle();

    const events = await rows("security_events");
    const alarm = events.find((e) => e.type === "kyc_upgrade_webhook_unparsed");
    expect(alarm).toBeDefined();
    expect(alarm!.severity).toBe("high");
    expect(alarm!.details).toMatch(/could not read/i);
    // It names what was missing, so the reader can compare against the documented shape.
    expect(alarm!.details).toMatch(/NO status/);
    // And no tier was invented from a payload we did not understand.
    expect((await userRow()).kyc_tier).toBe(1);
  });

  it("records two DIFFERENT unreadable upgrades separately, rather than colliding them", async () => {
    /*
     * The idempotency key used to be the literal `upgrade:unknown:` whenever the fields could
     * not be resolved. That is the same string for every customer, so the first unreadable
     * notification took the `(provider, event_ref)` mutex and every subsequent one — for a
     * DIFFERENT account, from a different customer — was deduped as a replay of it and never
     * recorded at all.
     *
     * So the failure compounded: one unreadable shape did not lose one approval, it lost every
     * approval that followed, and left a single row suggesting a single event.
     */
    await deliver({ accountNumber: "1100090001", tierGranted: 2 });
    await deliver({ accountNumber: "1100090002", tierGranted: 3 });
    await settle();

    const mutexRows = (await rows("webhook_logs")).filter(
      (l) => l.event_type === "account_upgrade" || String(l.event_ref).startsWith("upgrade:"),
    );
    const distinct = new Set(mutexRows.map((l) => String(l.event_ref).replace(/^released:\d+:/, "")));
    expect(distinct.size).toBe(2);

    // Both were alarmed, not just the first.
    const alarms = (await rows("security_events")).filter(
      (e) => e.type === "kyc_upgrade_webhook_unparsed",
    );
    expect(alarms).toHaveLength(2);
  });

  it("does NOT mistake a money-bearing transfer payload for an upgrade", async () => {
    /*
     * The tolerance must not steal a credit. A transfer carries lowercase `accountnumber`
     * plus an `amount`; routing that down the upgrade path would ack it 200, move no money,
     * and lose a customer's deposit.
     */
    const res = await deliver(
      {
        accountnumber: ACCOUNT,
        amount: "5000.00",
        nipsessionid: "SESSION-12345",
        status: "Completed",
        narration: "Trf from someone",
      },
      { event: null },
    );
    await settle();

    const logs = await rows("webhook_logs");
    // Whatever happened, it was NOT classified as an account upgrade.
    expect(logs.some((l) => l.event_type === "account_upgrade")).toBe(false);
    expect((await userRow()).kyc_tier).toBe(1);
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// The controls that must keep working
// ═════════════════════════════════════════════════════════════════════════════

describe("the controls around the endpoint", () => {
  it("does not grant a tier when 9PSB's own status API still says Pending", async () => {
    /*
     * The disagreement guard, and it stays. A Basic credential proves the caller, not the
     * content — so an approval claimed by a webhook body but not by 9PSB's status API must
     * not raise a customer's transfer limits. The delivery is acked, the log row is released
     * so a later retry can succeed, and the disagreement is alarmed.
     */
    stub.statusResponse = STATUS_PENDING;
    const res = await deliver({
      accountNumber: ACCOUNT,
      status: "Completed",
      message: "Account upgraded to tierX",
    });
    expect(res.status).toBe(200);
    await settle();

    expect((await userRow()).kyc_tier).toBe(1);
    const events = await rows("security_events");
    expect(events.some((e) => e.type === "kyc_upgrade_status_disagreement")).toBe(true);
    // Released, so 9PSB's next attempt is not deduped against a delivery that did not finish.
    const logs = await rows("webhook_logs");
    expect(logs.some((l) => String(l.event_ref).startsWith("released:"))).toBe(true);
  });

  it("answers the unauthenticated ping so 9PSB can prove reachability", async () => {
    const res = await fetch(`${base}/api/webhooks/psb/ping`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { ok?: boolean }).ok).toBe(true);
  });

  it("returns 403 when the IP allowlist is on and the caller is not on it", async () => {
    process.env.WEBHOOK_IP_ALLOWLIST_ENABLED = "true";
    process.env.WEBHOOK_ALLOWED_IPS = "203.0.113.7";
    const res = await deliver({ accountNumber: ACCOUNT, status: "Completed" });
    expect(res.status).toBe(403);
  });

  it("returns 503 when the allowlist is on with an empty list — fails closed and loudly", async () => {
    process.env.WEBHOOK_IP_ALLOWLIST_ENABLED = "true";
    process.env.WEBHOOK_ALLOWED_IPS = "";
    const res = await deliver({ accountNumber: ACCOUNT, status: "Completed" });
    expect(res.status).toBe(503);
  });

  it("allows the caller through when its IP IS on the allowlist", async () => {
    // Proves the 403 above is the allowlist deciding, not the allowlist being broken.
    process.env.WEBHOOK_IP_ALLOWLIST_ENABLED = "true";
    process.env.WEBHOOK_ALLOWED_IPS = "127.0.0.1";
    const res = await deliver({
      accountNumber: ACCOUNT,
      status: "Completed",
      message: "Account upgraded to tierX",
    });
    expect(res.status).toBe(200);
    await settle();
    expect((await userRow()).kyc_tier).toBe(2);
  });
});


// ═════════════════════════════════════════════════════════════════════════════
// THE SAME FAULTS, ACROSS EVERY PROVIDER
// ═════════════════════════════════════════════════════════════════════════════
//
// The four faults above were found on the 9PSB upgrade path, but only two of the fixes were
// 9PSB-specific. The other two are classes of defect, and the same classes were present on the
// card-issuer, VTpass and Flutterwave paths — two of them on real money rather than on a KYC flag.
//
// This block pins the shared behaviour. The card issuer and VTpass have their OWN routes and do not
// go through `handleInboundWebhook` at all, so nothing about the generic pipeline can be assumed to
// reach them; only `psb` and `flutterwave` are in the registry.

describe("the rate-limit exemption covers every provider, not just 9PSB", () => {
  it("exempts /api/webhooks/ by ORIGINAL url, which is what mounting breaks", async () => {
    /*
     * `generalApiLimiter` is mounted with `app.use("/api/", …)`, and inside a mounted handler
     * Express rewrites `req.url` — and therefore `req.path` — relative to the mount point. So
     * `req.path` there is `/webhooks/psb`, NOT `/api/webhooks/psb`.
     *
     * A `skip` written against `req.path` would therefore never match and the exemption would
     * silently do nothing, which is indistinguishable from not having written it. This asserts the
     * exemption against the paths every provider actually uses, including the two that have their
     * own routes and never touch the generic pipeline.
     */
    const app = express();
    app.set("trust proxy", 1);
    app.use("/api/", generalApiLimiter);
    for (const p of ["psb", "swerv", "vtpass", "flutterwave", "email/resend"]) {
      app.post(`/api/webhooks/${p}`, (_req, res) => res.json({ ok: true }));
    }
    const srv = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const addr = srv.address();
    const root = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

    try {
      for (const p of ["psb", "swerv", "vtpass", "flutterwave", "email/resend"]) {
        // 150 is past the 120/min customer budget; every one must be served.
        const results = await Promise.all(
          Array.from({ length: 150 }, () =>
            fetch(`${root}/api/webhooks/${p}`, { method: "POST" }).then((r) => r.status),
          ),
        );
        expect(results.filter((s) => s === 429), `${p} was rate-limited`).toHaveLength(0);
      }
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it("does not exempt a path that merely mentions webhooks elsewhere", async () => {
    // The exemption is a prefix test on the real target, so it must not be fooled by a query string
    // or by the word appearing later in the path.
    const app = express();
    app.set("trust proxy", 1);
    app.use("/api/", generalApiLimiter);
    app.get("/api/admin/diag/webhook-failures", (_req, res) => res.json({ ok: true }));
    const srv = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const addr = srv.address();
    const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/api/admin/diag/webhook-failures`;
    let sawLimit = false;
    for (let i = 0; i < 200; i += 1) {
      if ((await fetch(url)).status === 429) {
        sawLimit = true;
        break;
      }
    }
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    expect(sawLimit).toBe(true);
  });
});

describe("a money event with no reference is never silently acked", () => {
  /*
   * The worst of the faults found while extending this, and it is on real customer deposits rather
   * than on a KYC flag.
   *
   * `PsbInboundWebhook` fell back to `providerRef: ""` for BOTH bank-credit shapes, and
   * `FlutterwaveInboundWebhook` did the same for card credits. An empty string is FALSY, so
   * `handleInboundWebhook`'s `if (evt.kind === "ignored" || !evt.providerRef)` branch caught a REAL
   * INFLOW and answered `200` with the provider's success envelope: no wallet credited, no
   * quarantine row, no alert. The provider records it delivered and stops retrying, and the only
   * trace is a receipt row reading `ignored`.
   *
   * Two independent fixes, and both are asserted: the providers now derive a content digest so a
   * durable key always exists, and the pipeline refuses to ack a money-bearing event without one.
   */
  it("gives an unreferenced 9PSB credit a durable key instead of discarding it", async () => {
    const res = await deliver(
      {
        // A credit: destination account and an amount, but no nipsessionid, transactionref or orderref.
        accountnumber: ACCOUNT,
        amount: "5000.00",
        sendername: "Someone",
      },
      { event: null },
    );
    await settle();

    /*
     * The ack itself is not the interesting part and is unchanged: this pipeline acks fast and
     * confirms afterwards, for every credit, so that a provider never waits on a wallet lock.
     *
     * What changed is everything after it. Before, `providerRef` was `""`, the pipeline read that as
     * "nothing to key on, nothing to do", and the delivery was marked `ignored` and forgotten — a
     * deposit gone with no alert and nothing to reconcile from. Now it has a content-derived key, so
     * it is claimed, attempted, and — because an unreferenced credit cannot be requeried — recorded
     * as FAILED in the dead-letter queue where somebody will see it.
     */
    expect(res.status).toBe(200);

    const logs = await rows("webhook_logs");
    // Never the old silent-drop verdict.
    expect(logs.every((l) => l.status !== "ignored")).toBe(true);
    // A durable, content-derived key exists — not an empty string, not a timestamp.
    expect(logs.some((l) => String(l.event_ref).includes("unref:psb:short:"))).toBe(true);

    // It is queued for reconciliation rather than lost, and no wallet was credited on an
    // unconfirmable amount.
    const queue = await rows("webhook_queue");
    expect(queue).toHaveLength(1);
    expect(queue[0]!.status).toBe("failed");
  });

  it("BACKSTOP: the pipeline refuses to ack a money event whose provider gives no reference", async () => {
    /*
     * The central invariant, tested directly: money is never acked without a durable key.
     *
     * Every shipped provider now derives a digest, so this should be unreachable for them — which
     * is exactly why it is worth pinning separately. It is the guarantee that holds for a provider
     * added later whose author does not know about any of this, and a test that only exercised the
     * shipped parsers would not cover it at all.
     *
     * A minimal provider standing in for that future one: authenticates, and returns a credit with
     * an empty reference.
     */
    const app = express();
    app.set("trust proxy", 1);
    app.use(express.json());
    app.post("/api/webhooks/futureprovider", async (req: any, res) => {
      const provider = {
        name: "futureprovider",
        enabled: true,
        authenticate: () => true,
        parse: () => ({
          kind: "bank_credit" as const,
          providerRef: "",
          accountNumber: ACCOUNT,
          amount: "7500.00",
          currency: "NGN",
          raw: req.body,
        }),
        confirm: async () => ({ confirmed: true, amount: "7500.00" }),
        ack: () => ({ ok: true }),
      };
      await handleInboundWebhook(provider as any, req, res);
    });
    const srv = await new Promise<Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const addr = srv.address();
    const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/api/webhooks/futureprovider`;

    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deposit: true }),
      });
      // Refused, so the delivery stays in the provider's retry queue.
      expect(res.status).toBe(503);

      await settle();
      const events = await rows("security_events");
      const alarm = events.find((e) => e.type === "webhook_money_without_reference");
      expect(alarm).toBeDefined();
      expect(alarm!.severity).toBe("critical");
      // Nothing was quarantined: the amount is unconfirmed, so it must not reach a column whose
      // contract is that it has been verified.
      expect(alarm!.details).toMatch(/nothing was quarantined/i);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it("still acks a genuine no-op that carries no money", async () => {
    /*
     * The guard must be scoped to MONEY. A payload with nothing to do and no amount is a real
     * no-op and must still be acked, or we would 503 every harmless notification and provoke a
     * retry storm.
     */
    const res = await deliver({ somethingHarmless: true }, { event: null });
    expect(res.status).toBe(200);
    expect(res.json.code).toBe("00");
  });
});
