import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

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

vi.mock("../rateLimitStore.js", () => ({ sharedRateLimitStore: () => undefined }));

const stub = vi.hoisted(() => ({ statusResponse: null as unknown }));
vi.mock("../psb-waas", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, upgradeStatus: async () => stub.statusResponse };
});

vi.mock("../cards/kycSync", () => ({
  enqueueCardKycSync: async () => {},
  enqueueCardKycSyncStrict: async () => {},
  retryCardKycNow: async () => {},
  reviveSkippedCardKycSync: async () => 0,
}));

const { handleInboundWebhook } = await import("../webhooks/handleInboundWebhook.js");
const { PsbInboundWebhook } = await import("../webhooks/PsbInboundWebhook.js");
const { generalApiLimiter, webhookLimiter, webhookIpAllowlist } = await import("../security.js");

const ACCOUNT = "1100090121";
const USER_ID = "tier2-user-0000-0000-0000-00000001";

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
  }
  return { status: res.status, text, json };
}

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

describe("the complete path: request → auth → processing → database → acknowledgement", () => {
  it("accepts 9PSB's confirmed approval body and promotes the customer to Tier 2", async () => {
    const res = await deliver({
      accountNumber: ACCOUNT,
      status: "Completed",
      message: "Account upgraded to tierX",
    });

    expect(res.status).toBe(200);
    expect(res.json).toEqual({
      success: true,
      status: "success",
      code: "00",
      message: "Acknowledged",
    });

    await settle();

    const u = await userRow();
    expect(u.kyc_tier).toBe(2);
    expect(u.identity_status).toBe("VERIFIED");
    expect(u.nin_verified).toBe(true);
    expect(u.identity_pending_since).toBeNull();
    expect(u.kyc_rejection_reason).toBeNull();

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
    const logs = await rows("webhook_logs");
    expect(logs.filter((l) => l.event_ref === `upgrade:${ACCOUNT}:Completed`)).toHaveLength(1);
    expect(await rows("webhook_queue")).toHaveLength(1);
  });
});

describe("the upgrade re-rates the customer's risk", () => {
  it("moves an approved customer from MEDIUM to LOW", async () => {
    expect((await userRow()).risk_rating).toBe("MEDIUM");

    await deliver({ accountNumber: ACCOUNT, status: "Completed", message: "Account upgraded to tierX" });
    await settle();

    const u = await userRow();
    expect(u.nin_verified).toBe(true);
    expect(u.kyc_tier).toBe(2);
    expect(u.risk_rating).toBe("LOW");
  });

  it("leaves a declined customer's rating alone", async () => {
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
    await client.query(`UPDATE users SET risk_rating = 'BLOCKED' WHERE id = $1`, [USER_ID]);

    await deliver({ accountNumber: ACCOUNT, status: "Completed", message: "Account upgraded to tierX" });
    await settle();

    const u = await userRow();
    expect(u.kyc_tier).toBe(2);
    expect(u.risk_rating).toBe("BLOCKED");
  });
});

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
    expect(mail[0]!.html).toContain("Ada");
  });

  it("sends ONE email across the retries 9PSB send", async () => {
    const body = { accountNumber: ACCOUNT, status: "Completed", message: "Account upgraded to tierX" };
    for (let i = 0; i < 5; i += 1) await deliver(body);
    await settle();

    const mail = await outbox();
    expect(mail).toHaveLength(1);
    expect(mail[0]!.dedupe_key).toBe(`kyc-upgrade-approved:${USER_ID}:2`);
  });

  it("says nothing when the upgrade was declined", async () => {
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
    stub.statusResponse = STATUS_PENDING;
    await deliver({ accountNumber: ACCOUNT, status: "Completed", message: "Account upgraded to tierX" });
    await settle();

    expect((await userRow()).kyc_tier).toBe(1);
    expect(await outbox()).toHaveLength(0);
  });

  it("names Tier 3 when 9PSB grant Tier 3", async () => {
    await client.query(`UPDATE users SET kyc_tier = 2 WHERE id = $1`, [USER_ID]);
    await deliver({ accountNumber: ACCOUNT, status: "Completed", message: "Account upgraded to tier3" });
    await settle();

    const mail = await outbox();
    expect(mail).toHaveLength(1);
    expect(mail[0]!.dedupe_key).toBe(`kyc-upgrade-approved:${USER_ID}:3`);
    expect(mail[0]!.subject).toContain("Tier 3");
  });

  it("queues nothing, and complains about nothing, for a customer with no email address", async () => {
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

describe("the rate limiter no longer answers 9PSB with 429", () => {
  it("accepts a burst far beyond the 120/min customer budget", async () => {
    const results = await Promise.all(
      Array.from({ length: 200 }, (_, i) =>
        deliver({ accountNumber: `11000${String(i).padStart(5, "0")}`, status: "Pending" }),
      ),
    );

    const rateLimited = results.filter((r) => r.status === 429);
    expect(rateLimited).toHaveLength(0);
    expect(results.every((r) => r.status === 200)).toBe(true);
    // 200 real HTTP deliveries through the full webhook pipeline into a single-connection PGlite:
    // ~1.3s alone, but past vitest's 5s default when the whole suite competes for CPU. The limit
    // measures the harness, not the property under test (no 429s), so it is set explicitly.
  }, 30_000);

  it("still rate-limits ordinary API traffic, so the exemption is scoped", async () => {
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

describe("a rejected delivery is now visible in webhook_logs", () => {
  it("returns 401 and RECORDS the rejection when the credential is wrong", async () => {
    const res = await deliver(
      { accountNumber: ACCOUNT, status: "Completed", message: "Account upgraded to tierX" },
      { pass: "wrong-password" },
    );

    expect(res.status).toBe(401);
    expect(res.json).toEqual({ success: false, message: "Unauthorized" });

    const logs = await rows("webhook_logs");
    const receipt = logs.find((l) => l.event_ref === `receipt_upgrade:${ACCOUNT}:Completed`);
    expect(receipt).toBeDefined();
    expect(receipt!.status).toBe("rejected_bad_auth");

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
    const res = await deliver({ somethingNew: true, nested: { a: 1 } });
    expect(res.status).toBe(200);
    const logs = await rows("webhook_logs");
    expect(logs[0]!.event_ref).toMatch(/^receipt_nokey:[0-9a-f]{32}$/);
    expect(logs[0]!.status).toBe("auth_ok");
  });
});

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
    const res = await deliver({ accountNumber: ACCOUNT, tierGranted: 2 });
    expect(res.status).toBe(200);
    await settle();

    const events = await rows("security_events");
    const alarm = events.find((e) => e.type === "kyc_upgrade_webhook_unparsed");
    expect(alarm).toBeDefined();
    expect(alarm!.severity).toBe("high");
    expect(alarm!.details).toMatch(/could not read/i);
    expect(alarm!.details).toMatch(/NO status/);
    expect((await userRow()).kyc_tier).toBe(1);
  });

  it("records two DIFFERENT unreadable upgrades separately, rather than colliding them", async () => {
    await deliver({ accountNumber: "1100090001", tierGranted: 2 });
    await deliver({ accountNumber: "1100090002", tierGranted: 3 });
    await settle();

    const mutexRows = (await rows("webhook_logs")).filter(
      (l) => l.event_type === "account_upgrade" || String(l.event_ref).startsWith("upgrade:"),
    );
    const distinct = new Set(mutexRows.map((l) => String(l.event_ref).replace(/^released:\d+:/, "")));
    expect(distinct.size).toBe(2);

    const alarms = (await rows("security_events")).filter(
      (e) => e.type === "kyc_upgrade_webhook_unparsed",
    );
    expect(alarms).toHaveLength(2);
  });

  it("does NOT mistake a money-bearing transfer payload for an upgrade", async () => {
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
    expect(logs.some((l) => l.event_type === "account_upgrade")).toBe(false);
    expect((await userRow()).kyc_tier).toBe(1);
  });
});

describe("the controls around the endpoint", () => {
  it("does not grant a tier when 9PSB's own status API still says Pending", async () => {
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

describe("the rate-limit exemption covers every provider, not just 9PSB", () => {
  it("exempts /api/webhooks/ by ORIGINAL url, which is what mounting breaks", async () => {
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
  it("gives an unreferenced 9PSB credit a durable key instead of discarding it", async () => {
    const res = await deliver(
      {
        accountnumber: ACCOUNT,
        amount: "5000.00",
        sendername: "Someone",
      },
      { event: null },
    );
    await settle();

    expect(res.status).toBe(200);

    const logs = await rows("webhook_logs");
    expect(logs.every((l) => l.status !== "ignored")).toBe(true);
    expect(logs.some((l) => String(l.event_ref).includes("unref:psb:short:"))).toBe(true);

    const queue = await rows("webhook_queue");
    expect(queue).toHaveLength(1);
    expect(queue[0]!.status).toBe("failed");
  });

  it("BACKSTOP: the pipeline refuses to ack a money event whose provider gives no reference", async () => {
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
      expect(res.status).toBe(503);

      await settle();
      const events = await rows("security_events");
      const alarm = events.find((e) => e.type === "webhook_money_without_reference");
      expect(alarm).toBeDefined();
      expect(alarm!.severity).toBe("critical");
      expect(alarm!.details).toMatch(/nothing was quarantined/i);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it("still acks a genuine no-op that carries no money", async () => {
    const res = await deliver({ somethingHarmless: true }, { event: null });
    expect(res.status).toBe(200);
    expect(res.json.code).toBe("00");
  });
});
