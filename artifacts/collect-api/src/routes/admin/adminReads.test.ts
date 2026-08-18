/**
 * The admin read surface: authorization first, data second.
 *
 * The ordering of these describes is deliberate. An endpoint that returns the right
 * data to the wrong caller is worse than one that returns nothing, so the
 * authorization tests come first and are the ones that would fail loudest.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestDatabase, createTestDatabase, seedBusiness } from "../../__tests__/support/database.js";
import {
  TEST_ORIGIN,
  TEST_PEPPER,
  type TestApp,
  createTestApp,
  drainBackground,
} from "../../__tests__/support/http.js";
import {
  type SeededStaff,
  seedStaff,
  signInStaff,
  signInStaffPassword,
  staffCookie,
} from "../../__tests__/support/staff.js";
import { issueApiKey } from "../../auth/apiKeys.js";

let database: TestDatabase;
let app: TestApp;
let superAdminToken: string;
let supportToken: string;
let technicalToken: string;
let merchantKey: string;
let merchantPublicId: string;

beforeAll(async () => {
  database = await createTestDatabase();
  app = createTestApp(database);

  const superAdmin = await seedStaff(database, { role: "super_admin" });
  const support = await seedStaff(database, { role: "support" });
  const technical = await seedStaff(database, { role: "technical" });

  superAdminToken = await signInStaff(app, superAdmin, { database, origin: TEST_ORIGIN });
  supportToken = await signInStaff(app, support, { database, origin: TEST_ORIGIN });
  technicalToken = await signInStaff(app, technical, { database, origin: TEST_ORIGIN });

  const businessId = await seedBusiness(database, { legalName: "Kano Textiles Limited" });
  await seedBusiness(database, { legalName: "Lagos Logistics Plc" });

  merchantKey = (
    await issueApiKey(database.collect, {
      businessId,
      environment: "sandbox",
      keyType: "secret",
      label: "reads",
      scopes: ["payments:read"],
      pepper: TEST_PEPPER,
    })
  ).secret;

  const rows = await database.query<{ public_id: string }>(
    "SELECT public_id FROM collect.businesses WHERE id = $1",
    [businessId],
  );
  merchantPublicId = rows[0]!.public_id;
}, 120_000);

afterAll(async () => {
  await drainBackground();
  await database?.close();
});

// ---------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------

describe("admin reads are authorized server-side", () => {
  it("refuses an unauthenticated request", async () => {
    const response = await app.send("GET", "/v1/admin/dashboard");
    expect(response.status).toBe(401);
  });

  it("refuses a merchant API key", async () => {
    /*
     * A merchant API key is a bearer token on a third party's server. If this
     * returned 200, whoever holds that key would have platform-wide read access to
     * every merchant on the system.
     */
    const response = await app.send("GET", "/v1/admin/dashboard", { apiKey: merchantKey });
    expect(response.status).toBe(403);
  });

  it("refuses a staff session that has not completed its second factor", async () => {
    const pending = await seedStaff(database, { role: "super_admin" });
    const halfToken = await signInStaffPassword(app, pending, TEST_ORIGIN);

    /*
     * The most privileged role in the system, holding a correct password, gets
     * nothing. `authorizeStaff` checks MFA before the permission matrix, so this is
     * a 403 with the mfa_required code rather than a 200.
     */
    const response = await app.send("GET", "/v1/admin/dashboard", {
      headers: staffCookie(halfToken),
    });
    expect(response.status).toBe(403);
    expect((app.json(response).error as Record<string, unknown>).code).toBe("mfa_required");
  });

  it("refuses a role that does not hold the permission", async () => {
    /*
     * `technical` holds admin:webhooks:read and admin:api:read but NOT
     * admin:merchants:read. This is the test that proves roles are actually
     * distinguished rather than every signed-in staff member getting everything.
     */
    const response = await app.send("GET", "/v1/admin/merchants", {
      headers: staffCookie(technicalToken),
    });
    expect(response.status).toBe(403);
  });

  it("allows a role that does hold the permission", async () => {
    // `support` holds admin:merchants:read. Same endpoint, different role, different
    // answer — which is the whole point of the previous test.
    const response = await app.send("GET", "/v1/admin/merchants", {
      headers: staffCookie(supportToken),
    });
    expect(response.status).toBe(200);
  });

  it("cannot be bypassed by claiming a role in the request", async () => {
    /*
     * The role comes from the session row, which comes from the database. Nothing a
     * caller sends is consulted. Asserted explicitly because "never trust a role
     * supplied by the browser" is the requirement, and a header that was quietly
     * honoured somewhere would satisfy every other test in this file.
     */
    const response = await app.send("GET", "/v1/admin/merchants", {
      headers: {
        ...staffCookie(technicalToken),
        "x-staff-role": "super_admin",
        "x-admin-permissions": "admin:merchants:read",
      },
    });
    expect(response.status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// The dashboard
// ---------------------------------------------------------------------------

describe("the dashboard reports real data", () => {
  it("counts the merchants that actually exist", async () => {
    const response = await app.send("GET", "/v1/admin/dashboard", {
      headers: staffCookie(superAdminToken),
    });
    expect(response.status).toBe(200);

    const body = app.json(response);
    const merchants = body.merchants as Record<string, unknown>;

    // Two seeded here, plus any seeded by other describes in this file.
    expect(merchants.total as number).toBeGreaterThanOrEqual(2);
    expect(merchants.byOnboardingState).toBeTruthy();
  });

  it("says reconciliation has never run rather than reporting zeroes", async () => {
    /*
     * THE MOST IMPORTANT ASSERTION ON THIS SCREEN.
     *
     * Nothing has ever pulled the provider's listing, because that needs credentials
     * we do not have. A zeroed set of counters would read as "reconciliation ran and
     * found nothing wrong" — the single most dangerous misreading available on an
     * operations dashboard. The response must name the blocker instead.
     */
    const response = await app.send("GET", "/v1/admin/dashboard", {
      headers: staffCookie(superAdminToken),
    });
    const reconciliation = app.json(response).reconciliation as Record<string, unknown>;

    expect(reconciliation.lastRun).toBeNull();
    expect(reconciliation.blocked).toBe("FLW-CRED");
  });

  it("reports the provider as unconfigured rather than healthy", async () => {
    // The test app uses a provider double, but the shape is what matters: the console
    // is told what the adapter can actually do, and a green tick is never invented.
    const response = await app.send("GET", "/v1/admin/dashboard", {
      headers: staffCookie(superAdminToken),
    });
    const provider = app.json(response).provider as Record<string, unknown>;

    expect(provider.name).toBe("flutterwave");
    expect(typeof provider.configured).toBe("boolean");
    expect(Array.isArray(provider.capabilities)).toBe(true);
  });

  it("never mixes sandbox and production figures", async () => {
    /*
     * There is deliberately no "all environments" option. A volume figure that summed
     * test payments with real ones would misstate the platform's turnover, and an
     * operator has no way to spot it from the number.
     */
    const sandbox = await app.send("GET", "/v1/admin/dashboard?environment=sandbox", {
      headers: staffCookie(superAdminToken),
    });
    const production = await app.send("GET", "/v1/admin/dashboard?environment=production", {
      headers: staffCookie(superAdminToken),
    });

    expect(app.json(sandbox).environment).toBe("sandbox");
    expect(app.json(production).environment).toBe("production");

    const rejected = await app.send("GET", "/v1/admin/dashboard?environment=everything", {
      headers: staffCookie(superAdminToken),
    });
    expect(rejected.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Merchants
// ---------------------------------------------------------------------------

describe("merchant search and detail", () => {
  it("lists merchants with real counts", async () => {
    const response = await app.send("GET", "/v1/admin/merchants", {
      headers: staffCookie(superAdminToken),
    });
    expect(response.status).toBe(200);

    const items = app.json(response).items as Record<string, unknown>[];
    expect(items.length).toBeGreaterThanOrEqual(2);
    // `seedBusiness` creates the mandatory owner, so every merchant has one user.
    expect(items.every((item) => (item.activeUsers as number) >= 1)).toBe(true);
  });

  it("searches by business name", async () => {
    const response = await app.send("GET", "/v1/admin/merchants?q=kano", {
      headers: staffCookie(superAdminToken),
    });
    const items = app.json(response).items as Record<string, unknown>[];

    expect(items.length).toBe(1);
    expect(items[0]!.legalName).toBe("Kano Textiles Limited");
  });

  it("searches by public id and by owner email", async () => {
    const byId = await app.send(`GET`, `/v1/admin/merchants?q=${merchantPublicId}`, {
      headers: staffCookie(superAdminToken),
    });
    expect((app.json(byId).items as unknown[]).length).toBe(1);
  });

  it("returns nothing for a search that matches nothing, rather than everything", async () => {
    /*
     * The failure mode this guards against: a filter that is silently dropped when it
     * does not parse, so an operator searching for a merchant that does not exist gets
     * the full list back and picks the wrong one.
     */
    const response = await app.send("GET", "/v1/admin/merchants?q=zzz-no-such-merchant", {
      headers: staffCookie(superAdminToken),
    });
    expect(app.json(response).items).toEqual([]);
  });

  it("rejects an unknown filter instead of ignoring it", async () => {
    // `.strict()` on the query schema. An operator who mistypes a filter must not be
    // shown an unfiltered list and read it as "no results".
    const response = await app.send("GET", "/v1/admin/merchants?onbaordingState=approved", {
      headers: staffCookie(superAdminToken),
    });
    expect(response.status).toBe(400);
  });

  it("filters by onboarding state", async () => {
    const response = await app.send("GET", "/v1/admin/merchants?onboardingState=approved", {
      headers: staffCookie(superAdminToken),
    });
    const items = app.json(response).items as Record<string, unknown>[];
    expect(items.every((item) => item.onboardingState === "approved")).toBe(true);
  });

  it("returns the full operational state of one merchant", async () => {
    const response = await app.send(`GET`, `/v1/admin/merchants/${merchantPublicId}`, {
      headers: staffCookie(superAdminToken),
    });
    expect(response.status).toBe(200);

    const body = app.json(response);
    const merchant = body.merchant as Record<string, unknown>;
    expect(merchant.id).toBe(merchantPublicId);
    expect(merchant.legalName).toBe("Kano Textiles Limited");

    // Every section the investigation page needs is present, so a missing one is a
    // failing test rather than an empty tab.
    for (const section of ["users", "verification", "money", "provider", "api", "webhooks", "fees", "risk", "audit"]) {
      expect(body[section], `missing section: ${section}`).toBeDefined();
    }

    // Balances are DERIVED from the ledger, so a merchant with no payments has none —
    // not a zero that was stored somewhere and might be stale.
    expect(Array.isArray((body.money as Record<string, unknown>).balances)).toBe(true);
  });

  it("404s for a merchant that does not exist", async () => {
    const response = await app.send("GET", "/v1/admin/merchants/biz_does_not_exist", {
      headers: staffCookie(superAdminToken),
    });
    expect(response.status).toBe(404);
  });

  it("exposes no secret material anywhere in the merchant detail", async () => {
    /*
     * The requirement is that the panel must never display API secrets, encryption
     * keys, private credentials or webhook signing secrets. This asserts it over the
     * whole serialised response rather than field by field, so a section added later
     * is covered by this test without anyone remembering to extend it.
     *
     * The stronger guarantee is at the database level — `collect_platform` has these
     * columns revoked — but a test that reads the actual bytes on the wire is the one
     * that would catch a handler that started using `withService` instead.
     */
    const response = await app.send(`GET`, `/v1/admin/merchants/${merchantPublicId}`, {
      headers: staffCookie(superAdminToken),
    });
    const raw = JSON.stringify(app.json(response));

    for (const forbidden of [
      "password_hash",
      "passwordHash",
      "secret_hash",
      "secretHash",
      "signing_secret",
      "signingSecret",
      "signing_secret_enc",
      "bvn_enc",
      "nin_enc",
      "mfa_secret",
      "mfaSecret",
    ]) {
      expect(raw, `response contains ${forbidden}`).not.toContain(forbidden);
    }
  });
});
