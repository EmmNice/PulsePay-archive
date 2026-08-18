/**
 * Audit wiring.
 *
 * `recordAudit` was built and tested in Phase 3, but nothing called it. Phase 14 wires it
 * into the privileged actions §26 lists. These tests prove the rows actually land — an
 * audit facility nobody invokes is worse than none, because it looks present in review.
 *
 * The writes are dispatched on the background queue, so each test drains it before reading.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestDatabase, createTestDatabase, seedBusiness } from "../__tests__/support/database.js";
import { TEST_ORIGIN, type TestApp, createTestApp, drainBackground } from "../__tests__/support/http.js";
import { hashPassword } from "../auth/password.js";
import { SESSION_COOKIE_NAME } from "../auth/sessions.js";

let database: TestDatabase;
let app: TestApp;
let businessId: number;
let devCookie: string;
let sequence = 0;

const PASSWORD = "correct-horse-battery-staple";
const idem = () => `idem-${(sequence += 1)}-${Math.random().toString(36).slice(2, 10)}`;

function cookieToken(response: { headers: Record<string, string> }): string {
  const setCookie = response.headers["set-cookie"] ?? "";
  return new RegExp(`${SESSION_COOKIE_NAME}=([^;]*)`).exec(setCookie)?.[1] ?? "";
}

interface AuditRow {
  action: string;
  actor_type: string;
  actor_label: string | null;
  target_type: string | null;
  business_id: number | null;
}

async function auditRows(where: string, params: readonly unknown[]): Promise<AuditRow[]> {
  return database.query<AuditRow>(
    `SELECT action, actor_type, actor_label, target_type, business_id
       FROM collect.audit_logs WHERE ${where} ORDER BY id DESC`,
    params,
  );
}

beforeAll(async () => {
  database = await createTestDatabase();
  businessId = await seedBusiness(database, { legalName: "Audit Merchant" });
  const hash = await hashPassword(PASSWORD);
  await database.query(
    `INSERT INTO collect.business_users (public_id, business_id, email, role, status, password_hash, email_verified_at)
     VALUES ($1, $2, $3, 'developer', 'active', $4, now())`,
    ["usr_auditdev", businessId, "auditdev@example.test", hash],
  );
  app = createTestApp(database);
}, 60_000);

afterAll(async () => {
  await drainBackground();
  await database?.close();
});

describe("authentication is audited", () => {
  it("records a successful login, with the business and the attempted email", async () => {
    const login = await app.send("POST", "/v1/auth/login", {
      origin: TEST_ORIGIN,
      body: { email: "auditdev@example.test", password: PASSWORD },
    });
    devCookie = cookieToken(login);
    await drainBackground();

    const rows = await auditRows("action = $1 AND business_id = $2", [
      "auth.login_succeeded",
      businessId,
    ]);
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows[0]!.actor_type).toBe("business_user");
    expect(rows[0]!.actor_label).toBe("auditdev@example.test");
  });

  it("records a failed login without naming a business (no enumeration in the trail)", async () => {
    await app.send("POST", "/v1/auth/login", {
      origin: TEST_ORIGIN,
      body: { email: "auditdev@example.test", password: "wrong-password" },
    });
    await drainBackground();

    const rows = await auditRows("action = $1 AND actor_label = $2", [
      "auth.login_failed",
      "auditdev@example.test",
    ]);
    expect(rows.length).toBeGreaterThanOrEqual(1);
    // A failed login establishes no user, so the trail names none — matching the flat
    // enumeration-proof response.
    expect(rows[0]!.business_id).toBeNull();
    expect(rows[0]!.actor_type).toBe("system");
  });
});

describe("credential and configuration changes are audited", () => {
  it("records API key creation and revocation, never the secret", async () => {
    const created = await app.send("POST", "/v1/api_keys", {
      sessionToken: devCookie,
      origin: TEST_ORIGIN,
      idempotencyKey: idem(),
      body: { label: "Audited key", scopes: ["payments:read"] },
    });
    expect(created.status).toBe(201);
    const keyId = (app.json(created).apiKey as Record<string, unknown>).id as string;
    const secret = app.json(created).secret as string;

    await app.send("DELETE", `/v1/api_keys/${keyId}`, {
      sessionToken: devCookie,
      origin: TEST_ORIGIN,
    });
    await drainBackground();

    const createdRows = await auditRows("action = $1 AND target_id = $2", [
      "api_key.created",
      keyId,
    ]);
    const revokedRows = await auditRows("action = $1 AND target_id = $2", [
      "api_key.revoked",
      keyId,
    ]);
    expect(createdRows.length).toBe(1);
    expect(revokedRows.length).toBe(1);

    // The secret must never appear anywhere in the audit trail.
    const all = await database.query<{ blob: string }>(
      `SELECT coalesce(after::text,'') || coalesce(before::text,'') AS blob FROM collect.audit_logs`,
      [],
    );
    for (const row of all) expect(row.blob).not.toContain(secret);
  });

  it("records webhook endpoint creation", async () => {
    const created = await app.send("POST", "/v1/webhook_endpoints", {
      sessionToken: devCookie,
      origin: TEST_ORIGIN,
      idempotencyKey: idem(),
      body: { url: "https://merchant.example.com/hooks" },
    });
    expect(created.status).toBe(201);
    const id = (app.json(created).webhookEndpoint as Record<string, unknown>).id as string;
    await drainBackground();

    const rows = await auditRows("action = $1 AND target_id = $2", [
      "webhook.endpoint_created",
      id,
    ]);
    expect(rows.length).toBe(1);
    expect(rows[0]!.target_type).toBe("webhook_endpoint");
  });
});
