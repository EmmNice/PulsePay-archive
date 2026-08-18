/**
 * Security testing for the admin console's API.
 *
 * The requirement is explicit that this must not be a test that pages render — it must
 * prove that unauthorized requests actually fail. So almost every assertion in this file is
 * a refusal, and several of them attack the same boundary from two directions because a
 * one-directional check is how a bypass survives review.
 *
 * The areas covered, in the order the requirement lists them: IDOR, privilege escalation,
 * unauthorized admin API access, cross-merchant access, session handling, CSRF, XSS,
 * API authorization, sensitive data exposure, secret exposure.
 *
 * WHERE THE STRONGEST GUARANTEES ARE
 *
 * The database, not the handlers. The section on secret exposure asserts at the PRIVILEGE
 * level that the role serving admin reads cannot select a credential column and cannot
 * write anything at all — so those properties hold for code that has not been written yet,
 * which no amount of endpoint testing can achieve.
 */
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestDatabase, createTestDatabase, seedBusiness } from "./support/database.js";
import {
  TEST_ORIGIN,
  TEST_PEPPER,
  type TestApp,
  createTestApp,
  drainBackground,
} from "./support/http.js";
import { type SeededStaff, seedStaff, signInStaff, signInStaffPassword, staffCookie } from "./support/staff.js";
import { issueApiKey } from "../auth/apiKeys.js";
import { SESSION_COOKIE_NAME } from "../auth/sessions.js";
import { STAFF_SESSION_COOKIE_NAME } from "../admin/staffSessions.js";
import { hashPassword } from "../auth/password.js";
import { buildRouter } from "../routes/index.js";

let database: TestDatabase;
let app: TestApp;
let superAdmin: SeededStaff;
let support: SeededStaff;
let superToken: string;
let supportToken: string;
let merchantA: { id: number; publicId: string };
let merchantB: { id: number; publicId: string };
let keyA: string;
let sequence = 0;

const REASON = "Security test performing a deliberate, documented action.";

/** Every admin write endpoint, with a body that would be valid if it were authorized. */
function writeEndpoints(merchantPublicId: string): readonly { path: string; body: unknown }[] {
  return [
    { path: `/v1/admin/merchants/${merchantPublicId}/suspend`, body: { reason: REASON } },
    { path: `/v1/admin/merchants/${merchantPublicId}/restore`, body: { reason: REASON } },
    { path: `/v1/admin/merchants/${merchantPublicId}/enable_live`, body: { reason: REASON } },
    {
      path: `/v1/admin/merchants/${merchantPublicId}/risk_tier`,
      body: { riskTier: "high", reason: REASON },
    },
    {
      path: `/v1/admin/merchants/${merchantPublicId}/verification`,
      body: { decision: "approved", note: REASON },
    },
    {
      path: "/v1/admin/reconciliation/discrepancies/disc_whatever/resolve",
      body: { state: "resolved", note: REASON },
    },
    {
      path: "/v1/admin/reconciliation/unattributed/uai_whatever/resolve",
      body: { state: "resolved", note: REASON },
    },
    { path: "/v1/admin/webhooks/events/evt_whatever/retry", body: { endpointId: "whe_x" } },
    { path: "/v1/admin/config/currencies/USD", body: { enabled: true, reason: REASON } },
    {
      path: "/v1/admin/config/capabilities",
      body: {
        currency: "NGN",
        paymentMethod: "bank_transfer",
        enabled: true,
        confirmedSource: "test",
        reason: REASON,
      },
    },
  ];
}

/** Every admin read endpoint. */
const READ_PATHS = [
  "/v1/admin/dashboard",
  "/v1/admin/merchants",
  "/v1/admin/transactions",
  "/v1/admin/customers",
  "/v1/admin/webhooks/inbound",
  "/v1/admin/webhooks/deliveries",
  "/v1/admin/settlements",
  "/v1/admin/reconciliation/runs",
  "/v1/admin/reconciliation/discrepancies",
  "/v1/admin/reconciliation/unattributed",
  "/v1/admin/fees/rules",
  "/v1/admin/config/currencies",
  "/v1/admin/config/capabilities",
  "/v1/admin/provider/health",
  "/v1/admin/api/activity",
  "/v1/admin/audit",
  "/v1/admin/compliance/events",
  "/v1/admin/staff",
] as const;

async function newMerchant(name: string): Promise<{ id: number; publicId: string }> {
  sequence += 1;
  const id = await seedBusiness(database, {
    legalName: `${name} ${sequence}`,
    onboardingState: "approved",
    liveEnabled: true,
  });
  const rows = await database.query<{ public_id: string }>(
    "SELECT public_id FROM collect.businesses WHERE id = $1",
    [id],
  );
  return { id, publicId: rows[0]!.public_id };
}

beforeAll(async () => {
  database = await createTestDatabase();
  app = createTestApp(database);

  superAdmin = await seedStaff(database, { role: "super_admin" });
  support = await seedStaff(database, { role: "support" });
  superToken = await signInStaff(app, superAdmin, { database, origin: TEST_ORIGIN });
  supportToken = await signInStaff(app, support, { database, origin: TEST_ORIGIN });

  merchantA = await newMerchant("Alpha Trading Ltd");
  merchantB = await newMerchant("Beta Logistics Ltd");

  keyA = (
    await issueApiKey(database.collect, {
      businessId: merchantA.id,
      environment: "sandbox",
      keyType: "secret",
      label: "sec",
      scopes: ["payments:read", "customers:read"],
      pepper: TEST_PEPPER,
    })
  ).secret;
}, 180_000);

afterAll(async () => {
  await drainBackground();
  await database?.close();
});

// ---------------------------------------------------------------------------
// Unauthorized admin API access
// ---------------------------------------------------------------------------

describe("unauthorized access to the admin API", () => {
  it("refuses every read endpoint with no credential", async () => {
    for (const path of READ_PATHS) {
      const response = await app.send("GET", path);
      expect(response.status, path).toBe(401);
    }
  });

  it("refuses every write endpoint with no credential", async () => {
    for (const endpoint of writeEndpoints(merchantA.publicId)) {
      const response = await app.send("POST", endpoint.path, {
        origin: TEST_ORIGIN,
        body: endpoint.body,
      });
      expect(response.status, endpoint.path).toBe(401);
    }
  });

  it("refuses a merchant API key on every admin endpoint", async () => {
    /*
     * A merchant API key is a bearer token sitting on a third party's server. If any of
     * these returned data, whoever holds that key would have platform-wide access — the
     * single worst outcome available in this system.
     */
    for (const path of READ_PATHS) {
      const response = await app.send("GET", path, { apiKey: keyA });
      expect(response.status, path).toBe(403);
    }
    for (const endpoint of writeEndpoints(merchantA.publicId)) {
      const response = await app.send("POST", endpoint.path, {
        apiKey: keyA,
        body: endpoint.body,
      });
      expect(response.status, endpoint.path).toBe(403);
    }
  });

  it("refuses a merchant DASHBOARD session on the admin API", async () => {
    // A merchant user's own session, not a key. Same conclusion: a merchant may never
    // reach platform tooling, whichever of their two credential types they present.
    sequence += 1;
    const email = `owner-${sequence}@merchant.test`;
    await database.collect.withService(async ({ tx }) => {
      await tx.execute(sql`
        UPDATE collect.business_users
           SET email = ${email}, password_hash = ${await hashPassword("Merchant-Password-4471x")},
               status = 'active', password_changed_at = now()
         WHERE business_id = ${merchantA.id}
      `);
    });

    const login = await app.send("POST", "/v1/auth/login", {
      origin: TEST_ORIGIN,
      body: { email, password: "Merchant-Password-4471x" },
    });
    expect(login.status).toBe(200);

    const token = new RegExp(`${SESSION_COOKIE_NAME}=([^;]*)`).exec(
      login.headers["set-cookie"] ?? "",
    )?.[1];
    expect(token).toBeTruthy();

    const response = await app.send("GET", "/v1/admin/dashboard", {
      headers: { cookie: `${SESSION_COOKIE_NAME}=${token}` },
    });
    // 403, not 200 and not 404: authenticated, but the wrong kind of caller.
    expect(response.status).toBe(403);
  });

  it("refuses a fabricated staff cookie", async () => {
    // The cookie carries a token compared against a stored SHA-256 hash, so a guessed
    // value cannot match. Asserted because "the token is random" is a claim worth checking.
    const response = await app.send("GET", "/v1/admin/dashboard", {
      headers: { cookie: `${STAFF_SESSION_COOKIE_NAME}=not-a-real-token-just-a-guess` },
    });
    expect(response.status).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// Privilege escalation
// ---------------------------------------------------------------------------

describe("privilege escalation", () => {
  it("refuses support every single write endpoint", async () => {
    /*
     * Support holds NO write permission at all. Looping over every write endpoint rather
     * than sampling one, because a single endpoint that declared the wrong permission would
     * be a complete bypass and would pass a spot check.
     */
    for (const endpoint of writeEndpoints(merchantA.publicId)) {
      const response = await app.send("POST", endpoint.path, {
        origin: TEST_ORIGIN,
        headers: staffCookie(supportToken),
        body: endpoint.body,
      });
      expect(response.status, endpoint.path).toBe(403);
    }
  });

  it("ignores a role or permission claimed in headers or body", async () => {
    /*
     * "Never trust a role supplied by the browser." The role comes from the session row,
     * which comes from the database, and nothing a caller sends is consulted. Tested with
     * the obvious spoofs plus a body field, because a handler that spread the request body
     * into its own state would be caught by the last one.
     */
    const response = await app.send("POST", `/v1/admin/merchants/${merchantA.publicId}/suspend`, {
      origin: TEST_ORIGIN,
      headers: {
        ...staffCookie(supportToken),
        "x-staff-role": "super_admin",
        "x-admin-permissions": "admin:merchants:write",
        "x-role": "super_admin",
      },
      body: { reason: REASON, role: "super_admin", permissions: ["admin:merchants:write"] },
    });
    // 400 or 403 both acceptable — a strict body schema may reject the extra keys first.
    // What must NOT happen is 200.
    expect([400, 403]).toContain(response.status);

    const rows = await database.query<{ onboarding_state: string }>(
      "SELECT onboarding_state::text AS onboarding_state FROM collect.businesses WHERE id = $1",
      [merchantA.id],
    );
    expect(rows[0]!.onboarding_state).not.toBe("suspended");
  });

  it("gives a half-authenticated session nothing, whatever its role", async () => {
    // The most privileged role in the system, holding a correct password and no second
    // factor. `authorizeStaff` checks MFA before the matrix, so this is a denial rather
        // than a partial grant.
    const halfToken = await signInStaffPassword(app, superAdmin, TEST_ORIGIN);

    for (const path of READ_PATHS) {
      const response = await app.send("GET", path, { headers: staffCookie(halfToken) });
      expect(response.status, path).toBe(403);
      expect((app.json(response).error as Record<string, unknown>).code, path).toBe("mfa_required");
    }
  });

  it("does not let staff act as a merchant", async () => {
    /*
     * The other direction of the boundary. Staff must not create payments, mint API keys or
     * change bank details — those are the merchant's actions, and an audit trail attributing
     * them to a business user would be false.
     */
    for (const path of ["/v1/payments", "/v1/customers", "/v1/api_keys", "/v1/webhook_endpoints"]) {
      const response = await app.send("GET", path, { headers: staffCookie(superToken) });
      expect(response.status, path).toBe(403);
    }

    const created = await app.send("POST", "/v1/payments", {
      origin: TEST_ORIGIN,
      headers: staffCookie(superToken),
      idempotencyKey: `sec-${Date.now()}`,
      body: { reference: `SEC-${Date.now()}`, amount: 100_000, currency: "NGN" },
    });
    expect(created.status).toBe(403);
  });

  it("does not let a compliance reviewer lift a suspension", async () => {
    /*
     * A privilege-escalation path through a legitimate action: compliance holds
     * `admin:merchants:verify` but not `admin:merchants:write`, so if a verification review
     * could move suspended → approved it would be un-suspending without the permission.
     */
    const merchant = await newMerchant("Escalation Target Ltd");
    const compliance = await signInStaff(app, await seedStaff(database, { role: "compliance" }), {
      database,
      origin: TEST_ORIGIN,
    });

    await app.send("POST", `/v1/admin/merchants/${merchant.publicId}/suspend`, {
      origin: TEST_ORIGIN,
      headers: staffCookie(superToken),
      body: { reason: REASON },
    });

    const attempt = await app.send("POST", `/v1/admin/merchants/${merchant.publicId}/verification`, {
      origin: TEST_ORIGIN,
      headers: staffCookie(compliance),
      body: { decision: "approved", note: REASON },
    });
    expect(attempt.status).toBe(409);

    const rows = await database.query<{ onboarding_state: string; live_enabled: boolean }>(
      "SELECT onboarding_state::text AS onboarding_state, live_enabled FROM collect.businesses WHERE id = $1",
      [merchant.id],
    );
    expect(rows[0]!.onboarding_state).toBe("suspended");
    expect(rows[0]!.live_enabled).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// IDOR and cross-merchant access
// ---------------------------------------------------------------------------

describe("IDOR and cross-merchant access", () => {
  it("addresses every admin resource by opaque public id, never an internal integer", async () => {
    /*
     * The structural defence against enumeration. If any admin route took a numeric id,
     * an operator — or anyone who reached the endpoint — could walk the table. Read off the
     * real route table so a route added later is covered.
     */
    const offenders = buildRouter()
      .all()
      .filter((route) => route.path.startsWith("/v1/admin/"))
      .filter((route) => /:\w*(id|Id)\b/.test(route.path))
      .filter((route) => /:(index|number|num|rowId|internalId)\b/.test(route.path))
      .map((route) => route.path);

    expect(offenders).toEqual([]);
  });

  it("404s an unknown merchant rather than leaking whether the id exists", async () => {
    // And, importantly, does not 500 — a stack trace from a bad id is itself a disclosure.
    for (const id of ["biz_does_not_exist", "1", "0", "999999999", "'; DROP TABLE--"]) {
      const response = await app.send("GET", `/v1/admin/merchants/${encodeURIComponent(id)}`, {
        headers: staffCookie(superToken),
      });
      expect([400, 404], `${id} → ${response.status}`).toContain(response.status);
    }
  });

  it("keeps a merchant out of another merchant's data", async () => {
    // The pre-existing tenant boundary, re-checked here because the admin work added a new
    // database role and a regression would be catastrophic and quiet.
    const keyB = (
      await issueApiKey(database.collect, {
        businessId: merchantB.id,
        environment: "sandbox",
        keyType: "secret",
        label: "sec-b",
        // customers:read deliberately GRANTED, so this test exercises the TENANT boundary
        // rather than the scope check — the scope check has its own test, and a 403 here
        // would prove the wrong thing.
        scopes: ["payments:read", "customers:read"],
        pepper: TEST_PEPPER,
      })
    ).secret;

    // A key WITH customers:write, because the point of this test is the cross-tenant read
    // that follows, not the scope check (which has its own test).
    const writeKeyA = (
      await issueApiKey(database.collect, {
        businessId: merchantA.id,
        environment: "sandbox",
        keyType: "secret",
        label: "sec-a-write",
        scopes: ["customers:read", "customers:write"],
        pepper: TEST_PEPPER,
      })
    ).secret;

    const created = await app.send("POST", "/v1/customers", {
      apiKey: writeKeyA,
      idempotencyKey: `sec-cust-${Date.now()}`,
      body: { email: `private-${Date.now()}@a.test` },
    });
    expect(created.status).toBe(201);
    const customerId = (app.json(created).customer as Record<string, unknown>).id as string;

    const stolen = await app.send("GET", `/v1/customers/${customerId}`, { apiKey: keyB });
    expect(stolen.status).toBe(404);
  });

  it("refuses to deliver one merchant's webhook event to another's endpoint", async () => {
    /*
     * The cross-merchant leak the retry action would otherwise create: the event and the
     * endpoint are addressed independently, so the relationship has to be asserted.
     */
    const seed = async (businessId: number) => {
      sequence += 1;
      const eventId = `evt_sec_${sequence}_${Date.now().toString(36)}`;
      const endpointId = `whe_sec_${sequence}_${Date.now().toString(36)}`;
      await database.collect.withService(async ({ tx }) => {
        const endpoint = (
          await tx.execute(sql`
            INSERT INTO collect.webhook_endpoints
              (public_id, business_id, environment, url, signing_secret_enc, secret_last4,
               enabled_events, is_active)
            VALUES (${endpointId}, ${businessId}, 'sandbox',
                    ${`https://sec-${sequence}.example/hook`},
                    ${Buffer.from("x")}, 'abcd', ARRAY['*'], true)
            RETURNING id
          `)
        ) as unknown as { rows: { id: number }[] };
        const event = (
          await tx.execute(sql`
            INSERT INTO collect.webhook_events
              (public_id, business_id, environment, event_type, payload)
            VALUES (${eventId}, ${businessId}, 'sandbox', 'payment.succeeded', '{}'::jsonb)
            RETURNING id
          `)
        ) as unknown as { rows: { id: number }[] };
        await tx.execute(sql`
          INSERT INTO collect.webhook_deliveries
            (business_id, environment, webhook_event_id, webhook_endpoint_id, attempt_no, status)
          VALUES (${businessId}, 'sandbox', ${event.rows[0]!.id}, ${endpoint.rows[0]!.id}, 1, 'exhausted')
        `);
      });
      return { eventId, endpointId };
    };

    const victim = await seed(merchantA.id);
    const other = await seed(merchantB.id);

    const response = await app.send("POST", `/v1/admin/webhooks/events/${victim.eventId}/retry`, {
      origin: TEST_ORIGIN,
      headers: staffCookie(superToken),
      body: { endpointId: other.endpointId },
    });
    expect(response.status).toBe(400);
    expect(JSON.stringify(app.json(response))).toContain("different merchant");
  });

  it("does not let a merchant filter reveal another merchant's rows", async () => {
    // A filter is a filter, not an authorization boundary — but it must at least be honest.
    const response = await app.send("GET", `/v1/admin/transactions?merchantId=${merchantB.publicId}`, {
      headers: staffCookie(superToken),
    });
    expect(response.status).toBe(200);
    const items = app.json(response).items as { merchant: { id: string } }[];
    expect(items.every((item) => item.merchant.id === merchantB.publicId)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Session handling
// ---------------------------------------------------------------------------

describe("staff session handling", () => {
  it("rejects a session past its idle expiry", async () => {
    const staff = await seedStaff(database, { role: "operations" });
    const token = await signInStaff(app, staff, { database, origin: TEST_ORIGIN });

    await database.collect.withService(async ({ tx }) => {
      await tx.execute(sql`
        UPDATE collect.platform_staff_sessions
           SET expires_at = now() - interval '1 minute'
         WHERE platform_staff_id = ${staff.staffId} AND revoked_at IS NULL
      `);
    });

    const response = await app.send("GET", "/v1/admin/dashboard", { headers: staffCookie(token) });
    expect(response.status).toBe(401);
  });

  it("cannot be put into a state where the idle clock outlives the absolute ceiling", async () => {
    /*
     * The reason there are two clocks: a continuously active session must still end, or a
     * stolen cookie can be kept alive indefinitely by using it.
     *
     * This test originally tried to FORGE that state — a fresh idle clock with an expired
     * ceiling — and the database refused the UPDATE. That refusal is the stronger property,
     * so it is what gets asserted: the invariant is a CHECK constraint, not a convention the
     * renewal code has to remember.
     */
    const staff = await seedStaff(database, { role: "operations" });
    await signInStaff(app, staff, { database, origin: TEST_ORIGIN });

    let refused = false;
    try {
      await database.collect.withService(async ({ tx }) => {
        await tx.execute(sql`
          UPDATE collect.platform_staff_sessions
             SET expires_at = now() + interval '1 hour',
                 absolute_expires_at = now() - interval '1 minute'
           WHERE platform_staff_id = ${staff.staffId} AND revoked_at IS NULL
        `);
      });
    } catch {
      refused = true;
    }
    expect(refused, "the database allowed an idle clock beyond the absolute ceiling").toBe(true);
  });

  it("never renews the idle clock past the absolute ceiling", async () => {
    /*
     * The other half. Renewal uses LEAST(now + idle, absolute_expires_at), so a session
     * approaching its ceiling is not pushed beyond it — which is both the security property
     * and the reason the CHECK above never fires in normal operation.
     */
    const staff = await seedStaff(database, { role: "operations" });
    const token = await signInStaff(app, staff, { database, origin: TEST_ORIGIN });

    // Bring the ceiling to within a minute, which is far inside the 30-minute idle window.
    await database.collect.withService(async ({ tx }) => {
      await tx.execute(sql`
        UPDATE collect.platform_staff_sessions
           SET absolute_expires_at = now() + interval '1 minute',
               expires_at = now() + interval '30 seconds'
         WHERE platform_staff_id = ${staff.staffId} AND revoked_at IS NULL
      `);
    });

    // A request renews the idle clock on the background queue.
    expect((await app.send("GET", "/v1/admin/dashboard", { headers: staffCookie(token) })).status).toBe(200);
    await app.drain();

    const rows = await database.query<{ beyond: boolean }>(
      `SELECT (expires_at > absolute_expires_at) AS beyond
         FROM collect.platform_staff_sessions
        WHERE platform_staff_id = $1 AND revoked_at IS NULL`,
      [staff.staffId],
    );
    for (const row of rows) expect(row.beyond).toBe(false);
  });

  it("ends access immediately when the account is disabled", async () => {
    // The path that matters when somebody leaves the company: they lose access now, not
    // whenever their session happens to lapse.
    const staff = await seedStaff(database, { role: "operations" });
    const token = await signInStaff(app, staff, { database, origin: TEST_ORIGIN });

    expect((await app.send("GET", "/v1/admin/dashboard", { headers: staffCookie(token) })).status).toBe(200);

    await database.collect.withService(async ({ tx }) => {
      await tx.execute(sql`
        UPDATE collect.platform_staff SET status = 'disabled', disabled_at = now(),
               disabled_reason = 'left the company'
         WHERE id = ${staff.staffId}
      `);
    });

    const response = await app.send("GET", "/v1/admin/dashboard", { headers: staffCookie(token) });
    expect(response.status).toBe(401);
  });

  it("retires every session issued before a password change", async () => {
    /*
     * Otherwise changing a password after a suspected compromise accomplishes nothing: the
     * attacker's existing session keeps working.
     */
    const staff = await seedStaff(database, { role: "operations" });
    const token = await signInStaff(app, staff, { database, origin: TEST_ORIGIN });

    await database.collect.withService(async ({ tx }) => {
      await tx.execute(sql`
        UPDATE collect.platform_staff SET password_changed_at = now() + interval '1 second'
         WHERE id = ${staff.staffId}
      `);
    });

    const response = await app.send("GET", "/v1/admin/dashboard", { headers: staffCookie(token) });
    expect(response.status).toBe(401);
  });

  it("stores no usable session token, only a hash of one", async () => {
    const staff = await seedStaff(database, { role: "operations" });
    const token = await signInStaff(app, staff, { database, origin: TEST_ORIGIN });

    const rows = await database.query<{ token_hash: string }>(
      "SELECT token_hash FROM collect.platform_staff_sessions WHERE platform_staff_id = $1",
      [staff.staffId],
    );

    // A database disclosure must not yield a working session.
    for (const row of rows) {
      expect(row.token_hash).not.toBe(token);
      expect(row.token_hash).not.toContain(token);
    }
  });

  it("sets HttpOnly and SameSite on the staff cookie", async () => {
    const staff = await seedStaff(database, { role: "operations" });
    const login = await app.send("POST", "/v1/admin/auth/login", {
      origin: TEST_ORIGIN,
      body: { email: staff.email, password: staff.password },
    });

    const cookie = login.headers["set-cookie"] ?? "";
    // HttpOnly is what stops an injected script reading the session. Without it, every
    // other defence in this file is moot.
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toMatch(/SameSite=(Lax|None)/);
    expect(cookie).toContain("Path=/");
  });
});

// ---------------------------------------------------------------------------
// CSRF
// ---------------------------------------------------------------------------

describe("CSRF on the admin surface", () => {
  it("refuses every cookie-authenticated write with no Origin", async () => {
    /*
     * The staff cookie is as ambient as a merchant's, and a forged admin write suspends a
     * merchant or enables a currency. Checked across every write endpoint because the guard
     * is in shared middleware and a route that bypassed it would be invisible here
     * otherwise.
     */
    for (const endpoint of writeEndpoints(merchantA.publicId)) {
      const response = await app.send("POST", endpoint.path, {
        headers: staffCookie(superToken),
        body: endpoint.body,
      });
      expect(response.status, endpoint.path).toBe(403);
    }
  });

  it("refuses a write from an origin that is not allow-listed", async () => {
    for (const origin of ["https://attacker.example", "http://localhost:9999", "null"]) {
      const response = await app.send("POST", `/v1/admin/merchants/${merchantA.publicId}/suspend`, {
        origin,
        headers: staffCookie(superToken),
        body: { reason: REASON },
      });
      expect(response.status, origin).toBe(403);
    }
  });

  it("does not require an Origin for a READ", async () => {
    // A GET is not state-changing and requiring an Origin would break ordinary navigation.
    const response = await app.send("GET", "/v1/admin/dashboard", {
      headers: staffCookie(superToken),
    });
    expect(response.status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// XSS and response handling
// ---------------------------------------------------------------------------

describe("XSS and response handling", () => {
  it("returns merchant-supplied markup as JSON data, never as HTML", async () => {
    /*
     * A merchant controls their own legal name, and it flows to the admin console. The API's
     * job is to return it as a JSON string with a JSON content type and `nosniff`, so the
     * browser cannot be talked into executing it — and the console's job is to render it as
     * text, which React does by default.
     */
    sequence += 1;
    const hostile = `<script>alert(1)</script>${sequence}`;
    const merchant = await newMerchant(hostile);

    const response = await app.send("GET", `/v1/admin/merchants/${merchant.publicId}`, {
      headers: staffCookie(superToken),
    });
    expect(response.status).toBe(200);

    expect(response.headers["content-type"]).toContain("application/json");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");

    // The value survives intact as data — it is not stripped, which would corrupt a
    // legitimate name containing an angle bracket — and it is not reflected as HTML.
    const name = (app.json(response).merchant as Record<string, unknown>).legalName as string;
    expect(name).toContain("<script>");
  });

  it("sets the headers that make a JSON API unusable as an HTML injection vector", async () => {
    const response = await app.send("GET", "/v1/admin/dashboard", {
      headers: staffCookie(superToken),
    });

    expect(response.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(response.headers["x-frame-options"]).toBe("DENY");
    expect(response.headers["referrer-policy"]).toBe("no-referrer");
    // Admin responses contain amounts and customer details; a shared or disk cache holding
    // them is a disclosure nobody audits.
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("does not echo a rejected value back in a validation error", async () => {
    /*
     * An error that quoted the offending value would put attacker-controlled text into a
     * response, and on a money API the value might be a card number or an amount.
     */
    const response = await app.send("POST", `/v1/admin/merchants/${merchantA.publicId}/risk_tier`, {
      origin: TEST_ORIGIN,
      headers: staffCookie(superToken),
      body: { riskTier: "<img src=x onerror=alert(1)>", reason: REASON },
    });
    expect(response.status).toBe(400);
    expect(JSON.stringify(app.json(response))).not.toContain("onerror");
  });
});

// ---------------------------------------------------------------------------
// Secret and sensitive-data exposure
// ---------------------------------------------------------------------------

describe("secret exposure", () => {
  it("exposes no credential material across the entire admin read surface", async () => {
    /*
     * Asserted over the raw bytes of every read response rather than field by field, so an
     * endpoint or a section added later is covered without anyone remembering to extend
     * this test.
     */
    const forbidden = [
      "password_hash",
      "passwordHash",
      "secret_hash",
      "secretHash",
      "signing_secret",
      "signingSecret",
      "bvn_enc",
      "nin_enc",
      "mfa_secret",
      "mfaSecret",
      "token_hash",
      "tokenHash",
      "pepper",
      "COLLECT_ENCRYPTION_KEY",
    ];

    for (const path of READ_PATHS) {
      const response = await app.send("GET", path, { headers: staffCookie(superToken) });
      expect(response.status, path).toBe(200);
      const raw = JSON.stringify(app.json(response));
      for (const needle of forbidden) {
        expect(raw.includes(needle), `${path} exposes ${needle}`).toBe(false);
      }
    }
  });

  it("cannot read a credential column with the role that serves admin reads", async () => {
    /*
     * THE STRONGEST GUARANTEE IN THIS FILE, and the reason the column-level revokes exist.
     *
     * The tests above prove no current handler leaks a secret. This proves no FUTURE handler
     * can: the database role admin reads run under has SELECT revoked on these columns, so a
     * query asking for one fails rather than succeeding quietly.
     */
    const columns: readonly [string, string][] = [
      ["business_users", "password_hash"],
      ["business_users", "mfa_secret_enc"],
      ["api_keys", "secret_hash"],
      ["webhook_endpoints", "signing_secret_enc"],
      ["business_directors", "bvn_enc"],
      ["business_directors", "nin_enc"],
      ["platform_staff", "password_hash"],
      ["platform_staff", "mfa_secret_enc"],
    ];

    for (const [table, column] of columns) {
      let refused = false;
      try {
        await database.collect.withPlatformRead(async ({ tx }) => {
          await tx.execute(sql.raw(`SELECT ${column} FROM collect.${table} LIMIT 1`));
        });
      } catch {
        refused = true;
      }
      expect(refused, `collect_platform could read ${table}.${column}`).toBe(true);
    }
  });

  it("can still read the non-secret columns beside them", async () => {
    /*
     * The other half of the revoke-then-grant. A revoke that failed to restore the rest
     * would leave the console unable to list merchant users at all, and the test above would
     * pass happily.
     */
    await database.collect.withPlatformRead(async ({ tx }) => {
      await tx.execute(sql`SELECT email, role, status FROM collect.business_users LIMIT 1`);
      await tx.execute(sql`SELECT last4, scopes, revoked_at FROM collect.api_keys LIMIT 1`);
      await tx.execute(sql`SELECT url, secret_last4 FROM collect.webhook_endpoints LIMIT 1`);
      await tx.execute(sql`SELECT email, role, status FROM collect.platform_staff LIMIT 1`);
    });
  });

  it("cannot WRITE anything with the role that serves admin reads", async () => {
    /*
     * A bug in a read handler cannot mutate, and a compromised admin session cannot mutate
     * through a read path — because the connection serving reads holds no write privilege to
     * abuse. Tested against a representative write on the most sensitive tables.
     */
    const writes = [
      "UPDATE collect.businesses SET risk_tier = 'low'",
      "UPDATE collect.transactions SET status = 'successful'",
      "DELETE FROM collect.payment_discrepancies",
      "INSERT INTO collect.currency_config (currency, exponent, enabled) VALUES ('XXX', 2, true)",
      "UPDATE collect.platform_staff SET role = 'super_admin'",
    ];

    for (const statement of writes) {
      let refused = false;
      try {
        await database.collect.withPlatformRead(async ({ tx }) => {
          await tx.execute(sql.raw(statement));
        });
      } catch {
        refused = true;
      }
      expect(refused, `collect_platform performed: ${statement}`).toBe(true);
    }
  });

  it("cannot read the staff session table at all", async () => {
    // Session token hashes are not worth exposing alongside session metadata, so the whole
    // table is revoked rather than a column of it.
    let refused = false;
    try {
      await database.collect.withPlatformRead(async ({ tx }) => {
        await tx.execute(sql`SELECT * FROM collect.platform_staff_sessions LIMIT 1`);
      });
    } catch {
      refused = true;
    }
    expect(refused).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Audit integrity
// ---------------------------------------------------------------------------

describe("audit integrity", () => {
  it("cannot be altered or deleted by any application role", async () => {
    /*
     * An audit trail application code can rewrite is evidence of nothing. UPDATE and DELETE
     * are revoked from every application role, which is why this is asserted at the
     * privilege level rather than by checking that no handler does it.
     */
    for (const statement of [
      "UPDATE collect.audit_logs SET action = 'nothing.happened'",
      "DELETE FROM collect.audit_logs",
    ]) {
      for (const scope of ["service", "platform"] as const) {
        let refused = false;
        try {
          if (scope === "service") {
            await database.collect.withService(async ({ tx }) => {
              await tx.execute(sql.raw(statement));
            });
          } else {
            await database.collect.withPlatformRead(async ({ tx }) => {
              await tx.execute(sql.raw(statement));
            });
          }
        } catch {
          refused = true;
        }
        expect(refused, `${scope} performed: ${statement}`).toBe(true);
      }
    }
  });

  it("still records a privileged action, so the revoke did not silence it", async () => {
    /*
     * The failure this guards against is the worst possible outcome of a migration meant to
     * protect the audit trail: an over-broad revoke that also removed INSERT would silence
     * it, and `recordAudit` deliberately never throws — so nothing would fail.
     */
    const merchant = await newMerchant("Audit Integrity Ltd");
    await app.send("POST", `/v1/admin/merchants/${merchant.publicId}/risk_tier`, {
      origin: TEST_ORIGIN,
      headers: staffCookie(superToken),
      body: { riskTier: "elevated", reason: REASON },
    });
    await app.drain();

    const rows = await database.query<{ n: string }>(
      `SELECT count(*) AS n FROM collect.audit_logs
        WHERE business_id = $1 AND action = 'merchant.risk_tier_changed'`,
      [merchant.id],
    );
    expect(Number(rows[0]!.n)).toBe(1);
  });

  it("attributes a staff action to the staff member, not to the merchant", async () => {
    // An audit row that attributed a platform action to a business user would be false in a
    // way that is very hard to detect later.
    const merchant = await newMerchant("Attribution Ltd");
    await app.send("POST", `/v1/admin/merchants/${merchant.publicId}/suspend`, {
      origin: TEST_ORIGIN,
      headers: staffCookie(superToken),
      body: { reason: REASON },
    });
    await app.drain();

    const rows = await database.query<{ actor_type: string; actor_id: string; actor_label: string }>(
      `SELECT actor_type::text AS actor_type, actor_id, actor_label FROM collect.audit_logs
        WHERE business_id = $1 AND action = 'business.suspended' ORDER BY id DESC LIMIT 1`,
      [merchant.id],
    );

    expect(rows[0]!.actor_type).toBe("platform_staff");
    expect(rows[0]!.actor_id).toContain(`platform_staff:${superAdmin.staffId}`);
    expect(rows[0]!.actor_label).toBe(superAdmin.email);
  });
});
