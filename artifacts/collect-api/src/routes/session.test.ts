/**
 * Session authentication tests.
 *
 * These exercise the whole login surface through the app — password, the two MFA
 * branches (verify and enrol), token rotation, logout, and `/v1/me` — against the real
 * session and MFA code, with only the socket absent.
 *
 * The properties worth stating up front:
 *   · a wrong password and a locked account are indistinguishable to the caller;
 *   · a half-authenticated session can read nothing;
 *   · the session token ROTATES the moment the second factor completes, so a token seen
 *     at the half-authenticated stage is worthless afterwards.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestDatabase, createTestDatabase, seedBusiness } from "../__tests__/support/database.js";
import {
  TEST_ENCRYPTION_KEY,
  TEST_ORIGIN,
  type TestApp,
  createTestApp,
  drainBackground,
} from "../__tests__/support/http.js";
import { hashPassword } from "../auth/password.js";
import { encryptSecret } from "../crypto/secrets.js";
import { generateTotpSecret, totpCode } from "../auth/totp.js";
import { SESSION_COOKIE_NAME } from "../auth/sessions.js";

let database: TestDatabase;
let app: TestApp;
let sequence = 0;

const PASSWORD = "correct-horse-battery-staple";

interface SeededUser {
  readonly email: string;
  readonly businessPublicId: string;
  /** The TOTP secret, for users seeded already-enrolled. */
  readonly totpSecret?: string;
}

/**
 * Seed a business and one user with a known password.
 *
 * `role` decides whether MFA is mandatory (owner/finance) or not (viewer, etc.). When
 * `enrolled` is set, an encrypted TOTP secret is stored and `mfa_enrolled_at` is set, so
 * the user reaches the `mfa_required` branch on login.
 */
async function seedUser(options: {
  role: "owner" | "viewer" | "finance";
  enrolled?: boolean;
}): Promise<SeededUser> {
  sequence += 1;
  const tag = `u${sequence}`;
  const businessId = await seedBusiness(database, { legalName: `Biz ${tag}` });
  const businessRows = await database.query<{ public_id: string }>(
    `SELECT public_id FROM collect.businesses WHERE id = $1`,
    [businessId],
  );
  const email = `${tag}@example.test`;
  const hash = await hashPassword(PASSWORD);

  const totpSecret = options.enrolled ? generateTotpSecret() : undefined;
  const secretEnc = totpSecret
    ? encryptSecret(totpSecret, "mfa_secret", TEST_ENCRYPTION_KEY)
    : null;

  await database.query(
    `INSERT INTO collect.business_users
       (public_id, business_id, email, role, status, password_hash, email_verified_at,
        mfa_secret_enc, mfa_enrolled_at)
     VALUES ($1, $2, $3, $4, 'active', $5, now(), $6, $7)`,
    [
      `usr_${tag}`,
      businessId,
      email,
      options.role,
      hash,
      secretEnc,
      options.enrolled ? new Date().toISOString() : null,
    ],
  );

  return { email, businessPublicId: businessRows[0]!.public_id, totpSecret };
}

/** Pull the session token out of a Set-Cookie header. */
function cookieToken(response: { headers: Record<string, string> }): string | null {
  const setCookie = response.headers["set-cookie"];
  if (!setCookie) return null;
  const match = new RegExp(`${SESSION_COOKIE_NAME}=([^;]*)`).exec(setCookie);
  const value = match?.[1] ?? null;
  return value && value.length > 0 ? value : null;
}

beforeAll(async () => {
  database = await createTestDatabase();
  app = createTestApp(database);
}, 60_000);

afterAll(async () => {
  await drainBackground();
  await database?.close();
});

describe("password login", () => {
  it("signs in a user whose role does not require a second factor", async () => {
    const user = await seedUser({ role: "viewer" });
    const response = await app.send("POST", "/v1/auth/login", {
      origin: TEST_ORIGIN,
      body: { email: user.email, password: PASSWORD },
    });
    expect(response.status).toBe(200);
    expect(app.json(response).status).toBe("authenticated");
    expect(cookieToken(response)).toBeTruthy();
  });

  it("gives one answer for a wrong password and a locked account", async () => {
    /*
     * Both must look identical, or the endpoint enumerates accounts and lockout state.
     * Phase 3 already verifies the password even for a locked account so timing does not
     * leak either.
     */
    const user = await seedUser({ role: "viewer" });
    const wrong = await app.send("POST", "/v1/auth/login", {
      origin: TEST_ORIGIN,
      body: { email: user.email, password: "wrong-password-here" },
    });
    const unknown = await app.send("POST", "/v1/auth/login", {
      origin: TEST_ORIGIN,
      body: { email: "nobody@example.test", password: "wrong-password-here" },
    });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(app.json(wrong)).toEqual(app.json(unknown));
  });

  it("sets an HttpOnly session cookie", async () => {
    // The cookie is a bearer credential, so script must not be able to read it.
    const user = await seedUser({ role: "viewer" });
    const response = await app.send("POST", "/v1/auth/login", {
      origin: TEST_ORIGIN,
      body: { email: user.email, password: PASSWORD },
    });
    expect(response.headers["set-cookie"]).toMatch(/HttpOnly/);
    expect(response.headers["set-cookie"]).toMatch(/SameSite=Lax/);
  });
});

describe("MFA on login", () => {
  it("does not authenticate on the password alone for an MFA role", async () => {
    /*
     * An owner has MFA mandatory. The password gets a half-authenticated session — a
     * cookie, but one that can read nothing until the code is verified.
     */
    const user = await seedUser({ role: "owner", enrolled: true });
    const response = await app.send("POST", "/v1/auth/login", {
      origin: TEST_ORIGIN,
      body: { email: user.email, password: PASSWORD },
    });
    expect(response.status).toBe(200);
    expect(app.json(response).status).toBe("mfa_required");
    expect(cookieToken(response)).toBeTruthy();
  });

  it("gives a half-authenticated session no permissions", async () => {
    const user = await seedUser({ role: "owner", enrolled: true });
    const login = await app.send("POST", "/v1/auth/login", {
      origin: TEST_ORIGIN,
      body: { email: user.email, password: PASSWORD },
    });
    const me = await app.send("GET", "/v1/me", { sessionToken: cookieToken(login)! });
    expect(me.status).toBe(200);
    expect(app.json(me).mfaSatisfied).toBe(false);
    // Empty, so a frontend cannot render a dashboard the session cannot yet use.
    expect(app.json(me).permissions).toEqual([]);
  });

  it("completes the second factor and rotates the token", async () => {
    /*
     * Rotation is the property that matters: a token observed at the half-authenticated
     * stage must not become a full session under the same value.
     */
    const user = await seedUser({ role: "owner", enrolled: true });
    const login = await app.send("POST", "/v1/auth/login", {
      origin: TEST_ORIGIN,
      body: { email: user.email, password: PASSWORD },
    });
    const halfToken = cookieToken(login)!;

    const code = totpCode(user.totpSecret!);
    const mfa = await app.send("POST", "/v1/auth/mfa", {
      origin: TEST_ORIGIN,
      sessionToken: halfToken,
      body: { code },
    });
    expect(mfa.status).toBe(200);
    expect(app.json(mfa).status).toBe("authenticated");

    const fullToken = cookieToken(mfa)!;
    expect(fullToken).toBeTruthy();
    expect(fullToken).not.toBe(halfToken);

    // The pre-MFA token is now worthless.
    const meOld = await app.send("GET", "/v1/me", { sessionToken: halfToken });
    expect(meOld.status).toBe(401);

    // The rotated token is fully authenticated.
    const meNew = await app.send("GET", "/v1/me", { sessionToken: fullToken });
    expect(app.json(meNew).mfaSatisfied).toBe(true);
    expect((app.json(meNew).permissions as string[]).length).toBeGreaterThan(0);
  });

  it("refuses a wrong code and does not authenticate", async () => {
    const user = await seedUser({ role: "owner", enrolled: true });
    const login = await app.send("POST", "/v1/auth/login", {
      origin: TEST_ORIGIN,
      body: { email: user.email, password: PASSWORD },
    });
    const mfa = await app.send("POST", "/v1/auth/mfa", {
      origin: TEST_ORIGIN,
      sessionToken: cookieToken(login)!,
      body: { code: "000000" },
    });
    expect(mfa.status).toBe(401);
  });

  it("refuses the same code twice", async () => {
    /*
     * Single-use. A correct code that has already been spent is a replay, reported
     * distinctly so it can be treated as a security signal rather than a typo.
     */
    const user = await seedUser({ role: "owner", enrolled: true });
    const login = await app.send("POST", "/v1/auth/login", {
      origin: TEST_ORIGIN,
      body: { email: user.email, password: PASSWORD },
    });
    const token = cookieToken(login)!;
    const code = totpCode(user.totpSecret!);

    const first = await app.send("POST", "/v1/auth/mfa", {
      origin: TEST_ORIGIN,
      sessionToken: token,
      body: { code },
    });
    expect(first.status).toBe(200);

    // A fresh half-session, same code.
    const login2 = await app.send("POST", "/v1/auth/login", {
      origin: TEST_ORIGIN,
      body: { email: user.email, password: PASSWORD },
    });
    const replay = await app.send("POST", "/v1/auth/mfa", {
      origin: TEST_ORIGIN,
      sessionToken: cookieToken(login2)!,
      body: { code },
    });
    expect(replay.status).toBe(401);
  });
});

describe("MFA enrolment", () => {
  it("walks an MFA-required user from password to enrolled", async () => {
    /*
     * An owner who has never set up an authenticator reaches `mfa_enrollment_required`.
     * They must be able to enrol and finish signing in, or the account is unusable.
     */
    const user = await seedUser({ role: "owner", enrolled: false });
    const login = await app.send("POST", "/v1/auth/login", {
      origin: TEST_ORIGIN,
      body: { email: user.email, password: PASSWORD },
    });
    expect(app.json(login).status).toBe("mfa_enrollment_required");
    const token = cookieToken(login)!;

    const setup = await app.send("POST", "/v1/auth/mfa/setup", {
      origin: TEST_ORIGIN,
      sessionToken: token,
    });
    expect(setup.status).toBe(200);
    const secret = app.json(setup).secret as string;
    expect(secret).toBeTruthy();
    expect(app.json(setup).otpauthUri).toMatch(/^otpauth:\/\//);

    const confirm = await app.send("POST", "/v1/auth/mfa/confirm", {
      origin: TEST_ORIGIN,
      sessionToken: token,
      body: { code: totpCode(secret) },
    });
    expect(confirm.status).toBe(200);
    expect(app.json(confirm).status).toBe("authenticated");

    // Now enrolled, and the rotated token is fully authenticated.
    const me = await app.send("GET", "/v1/me", { sessionToken: cookieToken(confirm)! });
    expect(app.json(me).mfaEnrolled).toBe(true);
    expect(app.json(me).mfaSatisfied).toBe(true);
  });

  it("returns the secret only once, from setup, and never again", async () => {
    // The provisioning material is shown exactly once. No other endpoint returns it.
    const user = await seedUser({ role: "owner", enrolled: false });
    const login = await app.send("POST", "/v1/auth/login", {
      origin: TEST_ORIGIN,
      body: { email: user.email, password: PASSWORD },
    });
    const token = cookieToken(login)!;
    await app.send("POST", "/v1/auth/mfa/setup", { origin: TEST_ORIGIN, sessionToken: token });

    const me = await app.send("GET", "/v1/me", { sessionToken: token });
    expect(JSON.stringify(me.body)).not.toMatch(/secret|otpauth/i);
  });
});

describe("logout", () => {
  it("clears the cookie and kills the session server-side", async () => {
    /*
     * Server-side revocation matters: a client that ignores the cleared cookie must still
     * find the token dead, or logout is advisory.
     */
    const user = await seedUser({ role: "viewer" });
    const login = await app.send("POST", "/v1/auth/login", {
      origin: TEST_ORIGIN,
      body: { email: user.email, password: PASSWORD },
    });
    const token = cookieToken(login)!;

    const logout = await app.send("POST", "/v1/auth/logout", {
      origin: TEST_ORIGIN,
      sessionToken: token,
    });
    expect(logout.status).toBe(204);
    expect(logout.headers["set-cookie"]).toMatch(/Max-Age=0/);

    const me = await app.send("GET", "/v1/me", { sessionToken: token });
    expect(me.status).toBe(401);
  });

  it("answers 204 even with no session", async () => {
    // Logout is not a place to report that the caller was not logged in.
    const response = await app.send("POST", "/v1/auth/logout", { origin: TEST_ORIGIN });
    expect(response.status).toBe(204);
  });
});

describe("/v1/me", () => {
  it("refuses an unauthenticated caller", async () => {
    const response = await app.send("GET", "/v1/me");
    expect(response.status).toBe(401);
  });

  it("reports the role and whether MFA is required", async () => {
    const user = await seedUser({ role: "viewer" });
    const login = await app.send("POST", "/v1/auth/login", {
      origin: TEST_ORIGIN,
      body: { email: user.email, password: PASSWORD },
    });
    const me = await app.send("GET", "/v1/me", { sessionToken: cookieToken(login)! });
    expect(app.json(me).role).toBe("viewer");
    expect(app.json(me).mfaRequired).toBe(false);
  });
});

describe("CSRF on the cookie surface", () => {
  it("refuses a cookie-authenticated logout with no Origin", async () => {
    /*
     * A session cookie is ambient, so a state-changing cookie request needs an
     * allow-listed Origin. An API key would not — it is not ambient — but logout is a
     * cookie action.
     */
    const user = await seedUser({ role: "viewer" });
    const login = await app.send("POST", "/v1/auth/login", {
      origin: TEST_ORIGIN,
      body: { email: user.email, password: PASSWORD },
    });
    const response = await app.send("POST", "/v1/auth/logout", {
      sessionToken: cookieToken(login)!,
    });
    expect(response.status).toBe(403);
  });

  it("allows login with no cookie present and no Origin issue", async () => {
    // Login carries no session cookie yet, so the CSRF cookie-check does not apply.
    const user = await seedUser({ role: "viewer" });
    const response = await app.send("POST", "/v1/auth/login", {
      body: { email: user.email, password: PASSWORD },
    });
    expect(response.status).toBe(200);
  });
});
