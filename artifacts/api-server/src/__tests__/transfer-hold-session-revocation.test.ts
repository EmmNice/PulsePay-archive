import path from "path";

import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../db.js", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));
vi.mock("../securityTelemetry.js", () => ({
  logSecurityEvent: async () => {},
  getClientIp: () => null,
}));
vi.mock("../biometricAuth.js", () => ({ revokeBiometricToken: async () => {} }));
vi.mock("../biometricPin.js", () => ({ revokeTxnBiometricToken: async () => {} }));

const {
  applyTransferHold,
  revokeSessionsForSecurityAction,
  TRANSFER_HOLD_REASON,
} = await import("../transferHold.js");

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id varchar PRIMARY KEY,
      transfer_hold_until timestamp,
      transfer_hold_reason varchar,
      updated_at timestamp,
      postal_code                   varchar
    );
    CREATE TABLE sessions (
      sid varchar PRIMARY KEY,
      sess jsonb NOT NULL,
      expire timestamp NOT NULL
    );
    CREATE TABLE active_sessions (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      session_token text NOT NULL UNIQUE,
      device_info text,
      ip_address text,
      last_active timestamp DEFAULT now(),
      created_at timestamp DEFAULT now()
    );
    CREATE TABLE refresh_tokens (
      id serial PRIMARY KEY,
      family_id text NOT NULL,
      token_hash text NOT NULL UNIQUE,
      user_id varchar NOT NULL,
      device_id text,
      session_id text,
      client_kind text,
      device_info text,
      ip_address text,
      issued_at timestamp DEFAULT now(),
      expires_at timestamp NOT NULL,
      rotated_at timestamp,
      replaced_by_hash text,
      revoked_at timestamp,
      revoked_reason text,
      last_used_at timestamp
    );
  `);
});

async function seedRefreshFamilies() {
  await client.query(
    `INSERT INTO refresh_tokens (family_id, token_hash, user_id, session_id, expires_at) VALUES
       ('fam-current', 'h1', $1, 'current', now() + interval '30 days'),
       ('fam-other',   'h2', $1, 'other-1', now() + interval '30 days'),
       ('fam-orphan',  'h3', $1, NULL,      now() + interval '30 days'),
       ('fam-bob',     'h4', $2, 'unrelated', now() + interval '30 days')`,
    [USER, OTHER_USER],
  );
}

async function liveFamilies(): Promise<string[]> {
  const r = await client.query<{ family_id: string }>(
    `SELECT family_id FROM refresh_tokens WHERE revoked_at IS NULL ORDER BY family_id`,
  );
  return r.rows.map((row) => row.family_id);
}

const USER = "user-1";
const OTHER_USER = "user-2";

beforeEach(async () => {
  await client.exec(
    `DELETE FROM sessions; DELETE FROM active_sessions; DELETE FROM refresh_tokens; DELETE FROM users;`,
  );
  await client.query(`INSERT INTO users (id) VALUES ($1), ($2)`, [USER, OTHER_USER]);
});

async function seedSessions() {
  await client.query(
    `INSERT INTO sessions (sid, sess, expire) VALUES
       ('current',  $1::jsonb, now() + interval '1 day'),
       ('other-1',  $1::jsonb, now() + interval '1 day'),
       ('other-2',  $1::jsonb, now() + interval '1 day'),
       ('unrelated', $2::jsonb, now() + interval '1 day')`,
    [JSON.stringify({ userId: USER }), JSON.stringify({ userId: OTHER_USER })],
  );
  await client.query(
    `INSERT INTO active_sessions (user_id, session_token) VALUES
       ($1, 'current'), ($1, 'other-1'), ($1, 'other-2'), ($2, 'unrelated')`,
    [USER, OTHER_USER],
  );
}

async function remainingSessionSids(): Promise<string[]> {
  const r = await client.query<{ sid: string }>(`SELECT sid FROM sessions ORDER BY sid`);
  return r.rows.map((row) => row.sid);
}

async function remainingActiveSessionTokens(): Promise<string[]> {
  const r = await client.query<{ session_token: string }>(
    `SELECT session_token FROM active_sessions ORDER BY session_token`,
  );
  return r.rows.map((row) => row.session_token);
}

describe("applyTransferHold with currentSid — an authenticated action keeps its own session", () => {
  it("kills the other two sessions for the user, keeps 'current', and never touches another account's session", async () => {
    await seedSessions();
    await applyTransferHold(USER, TRANSFER_HOLD_REASON.PIN_CHANGED, { currentSid: "current" });

    expect(await remainingSessionSids()).toEqual(["current", "unrelated"]);
    expect(await remainingActiveSessionTokens()).toEqual(["current", "unrelated"]);
  });

  it("is idempotent — applying it twice leaves the same single surviving session", async () => {
    await seedSessions();
    await applyTransferHold(USER, TRANSFER_HOLD_REASON.PASSWORD_CHANGED, { currentSid: "current" });
    await applyTransferHold(USER, TRANSFER_HOLD_REASON.PASSWORD_CHANGED, { currentSid: "current" });

    expect(await remainingSessionSids()).toEqual(["current", "unrelated"]);
  });
});

describe("applyTransferHold with NO currentSid — a recovery flow trusts no session", () => {
  it("kills EVERY session for the user, including a hypothetical 'current' one, for PIN_RESET", async () => {
    await seedSessions();
    await applyTransferHold(USER, TRANSFER_HOLD_REASON.PIN_RESET);

    expect(await remainingSessionSids()).toEqual(["unrelated"]);
    expect(await remainingActiveSessionTokens()).toEqual(["unrelated"]);
  });

  it("never touches sessions belonging to a different account", async () => {
    await seedSessions();
    await applyTransferHold(USER, TRANSFER_HOLD_REASON.PIN_RESET);

    const unrelated = await client.query(`SELECT sid FROM sessions WHERE sid = 'unrelated'`);
    expect(unrelated.rows).toHaveLength(1);
  });
});

describe("refresh-token families are revoked with the sessions", () => {
  it("a password reset (no currentSid) revokes every refresh family for the account, and no one else's", async () => {
    await seedSessions();
    await seedRefreshFamilies();
    await applyTransferHold(USER, TRANSFER_HOLD_REASON.PASSWORD_CHANGED);

    expect(await liveFamilies()).toEqual(["fam-bob"]);
  });

  it("an authenticated change keeps only the current session's family", async () => {
    await seedSessions();
    await seedRefreshFamilies();
    await applyTransferHold(USER, TRANSFER_HOLD_REASON.PIN_CHANGED, { currentSid: "current" });

    expect(await liveFamilies()).toEqual(["fam-bob", "fam-current"]);
  });

  it("an administrative suspension revokes every refresh family for the account", async () => {
    await seedSessions();
    await seedRefreshFamilies();
    await revokeSessionsForSecurityAction(USER, { details: "suspended" });

    expect(await liveFamilies()).toEqual(["fam-bob"]);
  });
});

describe("the hold is applied even when there are no sessions to revoke", () => {
  it("does not throw, and still sets transferHoldUntil, when the user has never logged in from a second device", async () => {
    const until = await applyTransferHold(USER, TRANSFER_HOLD_REASON.PASSWORD_CHANGED);
    const row = await client.query<{ transfer_hold_until: string }>(
      `SELECT transfer_hold_until FROM users WHERE id = $1`,
      [USER],
    );
    expect(new Date(row.rows[0].transfer_hold_until).getTime()).toBe(until.getTime());
  });
});

describe("every route that reaches a credential-change reason passes the right currentSid shape", () => {
  const SRC = path.resolve(__dirname, "..");
  const read = (rel: string) =>
    require("fs")
      .readFileSync(path.join(SRC, rel), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/.*$/gm, "$1");

  it("PASSWORD_CHANGED (authenticated) and PIN_CHANGED and PHONE_CHANGED all pass currentSid — an authenticated action keeps its own session", () => {
    const routes = read("routes/routes.ts");
    for (const reason of ["PASSWORD_CHANGED", "PIN_CHANGED", "PHONE_CHANGED"]) {
      const at = routes.indexOf(`TRANSFER_HOLD_REASON.${reason}`);
      expect(at, `expected to find a call site for ${reason}`).toBeGreaterThan(-1);
      const call = routes.slice(at, at + 300);
      expect(call, reason).toContain("currentSid");
    }
  });

  it("PIN_RESET (an OTP recovery flow) passes NO currentSid — nothing is trusted", () => {
    const routes = read("routes/routes.ts");
    const at = routes.indexOf("TRANSFER_HOLD_REASON.PIN_RESET");
    expect(at).toBeGreaterThan(-1);
    const call = routes.slice(at, at + 200);
    expect(call).not.toContain("currentSid");
  });

  it("the emailed password-reset link (localAuth.ts) also passes no currentSid", () => {
    const localAuth = read("localAuth.ts");
    const at = localAuth.indexOf("TRANSFER_HOLD_REASON.PASSWORD_CHANGED");
    expect(at).toBeGreaterThan(-1);
    const call = localAuth.slice(at, at + 200);
    expect(call).not.toContain("currentSid");
  });

  it("no hand-written session DELETE survives outside transferHold.ts for these four flows", () => {
    const routes = read("routes/routes.ts");
    expect(routes).not.toMatch(/DELETE FROM sessions WHERE sess->>'userId' = \$\{userId\}/);
  });
});

describe("revokeSessionsForSecurityAction — an administrative action, with no transfer hold", () => {
  beforeEach(seedSessions);

  it("destroys every session for the account, including the acting one", async () => {
    await revokeSessionsForSecurityAction(USER, { details: "suspended" });

    expect(await remainingSessionSids()).toEqual(["unrelated"]);
    expect(await remainingActiveSessionTokens()).toEqual(["unrelated"]);
  });

  it("never touches another customer's sessions", async () => {
    await revokeSessionsForSecurityAction(USER, { details: "suspended" });

    const r = await client.query<{ sid: string }>(
      `SELECT sid FROM sessions WHERE sess->>'userId' = $1`,
      [OTHER_USER],
    );
    expect(r.rows.map((row) => row.sid)).toEqual(["unrelated"]);
  });

  it("applies NO transfer hold — that is what distinguishes it from a credential change", async () => {
    await revokeSessionsForSecurityAction(USER, { details: "suspended" });

    const r = await client.query<{ transfer_hold_until: string | null; transfer_hold_reason: string | null }>(
      `SELECT transfer_hold_until, transfer_hold_reason FROM users WHERE id = $1`,
      [USER],
    );
    expect(r.rows[0].transfer_hold_until).toBeNull();
    expect(r.rows[0].transfer_hold_reason).toBeNull();
  });

  it("is idempotent, so a repeated suspension is harmless", async () => {
    await revokeSessionsForSecurityAction(USER, { details: "suspended" });
    await revokeSessionsForSecurityAction(USER, { details: "suspended again" });

    expect(await remainingSessionSids()).toEqual(["unrelated"]);
  });

  it("the suspend route revokes on suspend and NOT on un-suspend", () => {
    const SRC = path.resolve(__dirname, "..");
    const routes = require("fs")
      .readFileSync(path.join(SRC, "routes/routes.ts"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:])\/\/.*$/gm, "$1");

    const at = routes.indexOf('app.patch("/api/admin/users/:userId/suspend"');
    expect(at).toBeGreaterThan(-1);
    const handler = routes.slice(at, at + 2500);

    expect(handler).toContain("revokeSessionsForSecurityAction(userId");
    const callAt = handler.indexOf("revokeSessionsForSecurityAction(userId");
    expect(handler.slice(0, callAt)).toMatch(/if \(suspend\) \{\s*$/m);
    expect(handler).not.toContain("applyTransferHold");
  });
});
