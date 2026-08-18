/**
 * Staff authentication and the boundary between the two audiences.
 *
 * The tests that matter here are the ones asserting that things DO NOT work: a
 * merchant key at an admin endpoint, a staff cookie at a merchant endpoint, a
 * password-only session anywhere. A suite that only proved the happy path would
 * pass just as well against a console with no authorization at all.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestDatabase, createTestDatabase, seedBusiness } from "../__tests__/support/database.js";
import {
  TEST_ORIGIN,
  TEST_PEPPER,
  type TestApp,
  createTestApp,
  drainBackground,
} from "../__tests__/support/http.js";
import {
  type SeededStaff,
  seedStaff,
  signInStaff,
  signInStaffPassword,
  staffCookie,
  staffTotpCode,
} from "../__tests__/support/staff.js";
import { issueApiKey } from "../auth/apiKeys.js";
import { SESSION_COOKIE_NAME } from "../auth/sessions.js";
import { STAFF_SESSION_COOKIE_NAME } from "../admin/staffSessions.js";

let database: TestDatabase;
let app: TestApp;
let superAdmin: SeededStaff;
let support: SeededStaff;
let merchantKey: string;

beforeAll(async () => {
  database = await createTestDatabase();
  app = createTestApp(database);

  superAdmin = await seedStaff(database, { role: "super_admin" });
  support = await seedStaff(database, { role: "support" });

  const businessId = await seedBusiness(database, { legalName: "Admin Boundary Ltd" });
  merchantKey = (
    await issueApiKey(database.collect, {
      businessId,
      environment: "sandbox",
      keyType: "secret",
      label: "boundary",
      scopes: ["payments:read", "customers:read"],
      pepper: TEST_PEPPER,
    })
  ).secret;
}, 90_000);

afterAll(async () => {
  await drainBackground();
  await database?.close();
});

// ---------------------------------------------------------------------------
// Sign-in
// ---------------------------------------------------------------------------

describe("staff sign-in", () => {
  it("signs a staff member in with a password and a second factor", async () => {
    const token = await signInStaff(app, superAdmin, { database, origin: TEST_ORIGIN });
    const response = await app.send("GET", "/v1/admin/me", { headers: staffCookie(token) });

    expect(response.status).toBe(200);
    const body = app.json(response);
    expect(body.authenticated).toBe(true);
    expect((body.staff as Record<string, unknown>).role).toBe("super_admin");
    expect((body.mfa as Record<string, unknown>).satisfied).toBe(true);
    expect((body.permissions as string[]).length).toBeGreaterThan(0);
  });

  it("refuses a wrong password with the same message as an unknown address", async () => {
    /*
     * The two responses must be indistinguishable, or the endpoint enumerates
     * PulsePay's staff directory — a list worth having before trying anything else.
     */
    const wrongPassword = await app.send("POST", "/v1/admin/auth/login", {
      origin: TEST_ORIGIN,
      body: { email: superAdmin.email, password: "Definitely-Not-The-Password-1" },
    });
    const unknownEmail = await app.send("POST", "/v1/admin/auth/login", {
      origin: TEST_ORIGIN,
      body: { email: "nobody-at-all@pulsepay.test", password: "Definitely-Not-The-Password-1" },
    });

    expect(wrongPassword.status).toBe(401);
    expect(unknownEmail.status).toBe(401);
    expect(app.json(wrongPassword)).toEqual(app.json(unknownEmail));
  });

  it("issues no usable session for a correct password alone", async () => {
    const half = await signInStaffPassword(app, support, TEST_ORIGIN);

    const me = await app.send("GET", "/v1/admin/me", { headers: staffCookie(half) });
    const body = app.json(me);

    expect(body.authenticated).toBe(true);
    expect((body.mfa as Record<string, unknown>).satisfied).toBe(false);
    /*
     * Empty, not merely unenforced. The console is told nothing about what the role
     * would hold once MFA is done, so a half-authenticated session cannot even be
     * used to map the permission model.
     */
    expect(body.permissions).toEqual([]);
  });

  it("rotates the session token when the second factor completes", async () => {
    const half = await signInStaffPassword(app, support, TEST_ORIGIN);
    const code = staffTotpCode(support);

    const completed = await app.send("POST", "/v1/admin/auth/mfa", {
      origin: TEST_ORIGIN,
      headers: staffCookie(half),
      body: { code },
    });
    expect(completed.status).toBe(200);

    const rotated = new RegExp(`${STAFF_SESSION_COOKIE_NAME}=([^;]*)`).exec(
      completed.headers["set-cookie"] ?? "",
    )?.[1];

    expect(rotated).toBeTruthy();
    /*
     * Session fixation: a token planted before authentication completed must not be
     * valid afterwards. If these were equal, an attacker who fixed the cookie would
     * hold a fully authorized session the moment the victim entered their code.
     */
    expect(rotated).not.toBe(half);

    /*
     * The old token is REJECTED, not merely unauthenticated. A present-but-invalid
     * cookie is refused by the authenticate stage before any handler runs, which is
     * the same treatment the merchant `/v1/me` gives a stale session — so the
     * console distinguishes "no cookie" (200, authenticated: false) from "a cookie
     * that is no longer good" (401, sign in again).
     */
    const oldToken = await app.send("GET", "/v1/admin/me", { headers: staffCookie(half) });
    expect(oldToken.status).toBe(401);
  });

  it("refuses a replayed second-factor code", async () => {
    /*
     * A dedicated fixture, because this test needs a staff member whose TOTP step
     * has not already been spent — and it deliberately does NOT use `signInStaff`,
     * which clears the replay marker to keep other tests workable. This is the test
     * that proves the marker does its job.
     */
    const target = await seedStaff(database, { role: "operations" });

    const half = await signInStaffPassword(app, target, TEST_ORIGIN);
    const code = staffTotpCode(target);

    const first = await app.send("POST", "/v1/admin/auth/mfa", {
      origin: TEST_ORIGIN,
      headers: staffCookie(half),
      body: { code },
    });
    expect(first.status).toBe(200);

    // The same code, against a fresh half-authenticated session. A captured code
    // must be useless the moment it has been spent, even to someone holding a valid
    // password — which is the entire value of the second factor.
    const second = await signInStaffPassword(app, target, TEST_ORIGIN);
    const replay = await app.send("POST", "/v1/admin/auth/mfa", {
      origin: TEST_ORIGIN,
      headers: staffCookie(second),
      body: { code },
    });
    expect(replay.status).toBe(401);
  });

  it("locks an account out after repeated failures", async () => {
    const victim = await seedStaff(database, { role: "operations" });

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await app.send("POST", "/v1/admin/auth/login", {
        origin: TEST_ORIGIN,
        body: { email: victim.email, password: "Wrong-Password-Attempt-99" },
      });
      expect(response.status).toBe(401);
    }

    // The correct password now fails too: lockout is checked before the password
    // result is acted on, so a locked account cannot be probed for correctness.
    const correct = await app.send("POST", "/v1/admin/auth/login", {
      origin: TEST_ORIGIN,
      body: { email: victim.email, password: victim.password },
    });
    expect(correct.status).toBe(401);
  });

  it("ends the session on logout, server-side as well as in the browser", async () => {
    const token = await signInStaff(app, superAdmin, { database, origin: TEST_ORIGIN });

    const loggedOut = await app.send("POST", "/v1/admin/auth/logout", {
      origin: TEST_ORIGIN,
      headers: staffCookie(token),
    });
    expect(loggedOut.status).toBe(204);
    expect(loggedOut.headers["set-cookie"]).toContain(`${STAFF_SESSION_COOKIE_NAME}=`);

    // The token is dead even though the test "browser" is still presenting it — a
    // client that ignores the cleared cookie must not keep a working session.
    const after = await app.send("GET", "/v1/admin/me", { headers: staffCookie(token) });
    expect(after.status).toBe(401);
    expect((app.json(after).error as Record<string, unknown>).message).toContain("ended");
  });

  it("reports no session rather than an error when nobody is signed in", async () => {
    // A cold page load is not a failure, and a 401 here would make the console's own
    // bootstrap look like an incident in the logs.
    const response = await app.send("GET", "/v1/admin/me");
    expect(response.status).toBe(200);
    expect(app.json(response)).toEqual({ authenticated: false });
  });
});

// ---------------------------------------------------------------------------
// The boundary between the two audiences
// ---------------------------------------------------------------------------

describe("the staff and merchant audiences do not overlap", () => {
  it("refuses a merchant API key at a staff endpoint", async () => {
    /*
     * THE ONE THAT MATTERS MOST. A merchant API key is a bearer token sitting on a
     * third party's server. An admin endpoint that accepted one would hand
     * platform-wide read access over every merchant to whoever holds it.
     *
     * `/v1/admin/me` is public, so this asserts against the permissioned surface
     * once it exists; for now the check is that a merchant key does not produce a
     * staff session.
     */
    const response = await app.send("GET", "/v1/admin/me", { apiKey: merchantKey });
    expect(response.status).toBe(200);
    expect(app.json(response).authenticated).toBe(false);
  });

  it("refuses a staff cookie at a merchant endpoint", async () => {
    const token = await signInStaff(app, superAdmin, { database, origin: TEST_ORIGIN });

    /*
     * A staff session must not be able to act AS a merchant. Beyond the data
     * question, an audit trail that attributed a merchant's own action — creating a
     * payment, minting a key — to a staff member would be false in a way that is
     * hard to detect later.
     *
     * 403 and not 404: the endpoint exists and the caller is authenticated. It is
     * the wrong sort of caller.
     */
    const response = await app.send("GET", "/v1/payments", { headers: staffCookie(token) });
    expect(response.status).toBe(403);
  });

  it("refuses a request presenting both a staff and a merchant credential", async () => {
    const token = await signInStaff(app, superAdmin, { database, origin: TEST_ORIGIN });

    /*
     * An operator who also has a test merchant account is entirely normal, so a
     * browser holding both cookies is a real situation. Whichever credential the
     * server chose, the caller would believe the other was in force — so the
     * effective privilege would be a property of our implementation order. Refused.
     */
    const response = await app.send("GET", "/v1/admin/me", {
      headers: { cookie: `${STAFF_SESSION_COOKIE_NAME}=${token}; ${SESSION_COOKIE_NAME}=anything` },
    });
    expect(response.status).toBe(401);
  });

  it("refuses a staff cookie presented alongside an API key", async () => {
    const token = await signInStaff(app, superAdmin, { database, origin: TEST_ORIGIN });
    const response = await app.send("GET", "/v1/admin/me", {
      apiKey: merchantKey,
      headers: staffCookie(token),
    });
    expect(response.status).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// CSRF
// ---------------------------------------------------------------------------

describe("staff writes are protected against cross-site requests", () => {
  it("refuses a cookie-authenticated staff write with no Origin", async () => {
    /*
     * The staff cookie is as ambient as the merchant one, and the consequences of a
     * forged admin write — suspending a merchant, enabling a currency — are worse.
     * Before this was wired up, the CSRF check looked only for
     * `pulse_collect_session=`, so every admin write was undefended while the code
     * read as though CSRF were handled.
     */
    const token = await signInStaff(app, superAdmin, { database, origin: TEST_ORIGIN });

    const response = await app.send("POST", "/v1/admin/auth/logout", {
      headers: staffCookie(token),
      // No origin.
    });
    expect(response.status).toBe(403);
  });

  it("refuses a staff write from an origin that is not allow-listed", async () => {
    const token = await signInStaff(app, superAdmin, { database, origin: TEST_ORIGIN });

    const response = await app.send("POST", "/v1/admin/auth/logout", {
      origin: "https://attacker.example",
      headers: staffCookie(token),
    });
    expect(response.status).toBe(403);
  });
});
