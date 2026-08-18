import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { login } from "./login.js";
import { hashPassword } from "./password.js";
import {
  SESSION_ABSOLUTE_MS,
  SESSION_COOKIE_NAME,
  SESSION_IDLE_MS,
  actorFor,
  completeMfa,
  createSession,
  mfaRequiredFor,
  revokeAllSessionsForUser,
  revokeSession,
  touchSession,
  verifySession,
} from "./sessions.js";
import { generateTotpSecret, totpCode } from "./totp.js";
import type { BusinessRole } from "../rbac/permissions.js";
import { type TestDatabase, createTestDatabase, seedBusiness } from "../__tests__/support/database.js";

const PASSWORD = "correct horse battery staple";

let database: TestDatabase;
let acme: number;
let globex: number;

/** Add a member, returning its id. */
async function addUser(
  businessId: number,
  email: string,
  role: BusinessRole,
  options: { password?: string | null; mfaEnrolled?: boolean } = {},
): Promise<number> {
  const hash =
    options.password === null ? null : await hashPassword(options.password ?? PASSWORD);
  const rows = await database.query<{ id: number }>(
    `INSERT INTO collect.business_users
       (public_id, business_id, email, role, status, password_hash, mfa_enrolled_at)
     VALUES ($1, $2, $3, $4, 'active', $5, $6)
     RETURNING id`,
    [
      `usr_${Math.random().toString(36).slice(2, 12)}`,
      businessId,
      email,
      role,
      hash,
      options.mfaEnrolled ? new Date().toISOString() : null,
    ],
  );
  return rows[0]!.id;
}

beforeAll(async () => {
  database = await createTestDatabase();
  acme = await seedBusiness(database, { legalName: "Acme Payments Ltd" });
  globex = await seedBusiness(database, { legalName: "Globex Trading Ltd" });
}, 60_000);

afterAll(async () => {
  await database?.close();
});

describe("cookie and policy constants", () => {
  it("uses a cookie name that cannot collide with the consumer platform", () => {
    // The consumer app uses pulse_user_session and pulse_admin_session. Collect is
    // a separately deployed application, and a shared name would let one product's
    // cookie be presented to the other's endpoints.
    expect(SESSION_COOKIE_NAME).toBe("pulse_collect_session");
    expect(SESSION_COOKIE_NAME).not.toBe("pulse_user_session");
    expect(SESSION_COOKIE_NAME).not.toBe("pulse_admin_session");
  });

  it("requires a second factor for the roles that can move or redirect money", () => {
    expect(mfaRequiredFor("owner")).toBe(true);
    expect(mfaRequiredFor("finance")).toBe(true);
    expect(mfaRequiredFor("developer")).toBe(false);
    expect(mfaRequiredFor("viewer")).toBe(false);
  });

  it("bounds a session by both an idle and an absolute clock", () => {
    expect(SESSION_IDLE_MS).toBeLessThan(SESSION_ABSOLUTE_MS);
  });
});

describe("password login", () => {
  it("signs in a role that does not require a second factor", async () => {
    await addUser(acme, "dev@acme.test", "developer");
    const result = await login(database.collect, {
      email: "dev@acme.test",
      password: PASSWORD,
    });
    expect(result.outcome).toBe("success");
    if (result.outcome === "success") {
      expect(result.businessId).toBe(acme);
      const check = await verifySession(database.collect, result.session.token);
      expect(check.ok).toBe(true);
      if (check.ok) expect(check.principal.mfaSatisfied).toBe(true);
    }
  });

  it("rejects a wrong password", async () => {
    await addUser(acme, "wrong@acme.test", "developer");
    const result = await login(database.collect, {
      email: "wrong@acme.test",
      password: "not the password",
    });
    expect(result.outcome).toBe("invalid_credentials");
  });

  it("rejects an unknown address with the same answer", async () => {
    // Identical outcome, so the response does not distinguish "no such account"
    // from "wrong password".
    const result = await login(database.collect, {
      email: "nobody@nowhere.test",
      password: PASSWORD,
    });
    expect(result.outcome).toBe("invalid_credentials");
  });

  it("is case-insensitive and trims the address", async () => {
    await addUser(acme, "Case@Acme.test", "developer");
    const result = await login(database.collect, {
      email: "  CASE@ACME.TEST  ",
      password: PASSWORD,
    });
    expect(result.outcome).toBe("success");
  });

  it("refuses an invited member who has no password yet", async () => {
    await addUser(acme, "invited@acme.test", "developer", { password: null });
    const result = await login(database.collect, {
      email: "invited@acme.test",
      password: PASSWORD,
    });
    expect(result.outcome).toBe("invalid_credentials");
  });

  it("refuses a disabled member", async () => {
    const id = await addUser(acme, "gone@acme.test", "developer");
    await database.query(`UPDATE collect.business_users SET status = 'disabled' WHERE id = $1`, [id]);
    const result = await login(database.collect, {
      email: "gone@acme.test",
      password: PASSWORD,
    });
    expect(result.outcome).toBe("invalid_credentials");
  });

  it("clears the failure counter on success", async () => {
    const id = await addUser(acme, "counter@acme.test", "developer");
    await login(database.collect, { email: "counter@acme.test", password: "wrong" });
    await login(database.collect, { email: "counter@acme.test", password: PASSWORD });
    const rows = await database.query<{ failed_login_count: number; last_login_at: string | null }>(
      `SELECT failed_login_count, last_login_at FROM collect.business_users WHERE id = $1`,
      [id],
    );
    expect(rows[0]!.failed_login_count).toBe(0);
    expect(rows[0]!.last_login_at).not.toBeNull();
  });
});

describe("one address, several merchants", () => {
  beforeEach(async () => {
    await database.query(`DELETE FROM collect.business_users WHERE email = 'shared@books.test'`);
  });

  it("asks which business when the password matches more than one", async () => {
    // A bookkeeper working for two merchants is an ordinary case, not an attack.
    await addUser(acme, "shared@books.test", "finance");
    await addUser(globex, "shared@books.test", "finance");

    const result = await login(database.collect, {
      email: "shared@books.test",
      password: PASSWORD,
    });
    expect(result.outcome).toBe("business_selection_required");
    if (result.outcome === "business_selection_required") {
      expect(result.candidates).toHaveLength(2);
      expect(result.candidates.map((c) => c.legalName).sort()).toEqual([
        "Acme Payments Ltd",
        "Globex Trading Ltd",
      ]);
    }
  });

  it("signs straight in when the business is named", async () => {
    await addUser(acme, "shared@books.test", "finance", { mfaEnrolled: true });
    await addUser(globex, "shared@books.test", "finance", { mfaEnrolled: true });

    const businesses = await database.query<{ public_id: string }>(
      `SELECT public_id FROM collect.businesses WHERE id = $1`,
      [globex],
    );
    const result = await login(database.collect, {
      email: "shared@books.test",
      password: PASSWORD,
      businessPublicId: businesses[0]!.public_id,
    });
    expect(result.outcome).toBe("mfa_required");
    if (result.outcome === "mfa_required") expect(result.businessId).toBe(globex);
  });

  it("only names businesses once a password has matched", async () => {
    // The candidate list is unreachable without the password, so it discloses
    // nothing to someone merely guessing addresses.
    await addUser(acme, "shared@books.test", "finance");
    await addUser(globex, "shared@books.test", "finance");
    const result = await login(database.collect, {
      email: "shared@books.test",
      password: "wrong password entirely",
    });
    expect(result.outcome).toBe("invalid_credentials");
  });

  it("does not reveal a business that the password does not open", async () => {
    await addUser(acme, "shared@books.test", "finance");
    await addUser(globex, "shared@books.test", "finance", { password: "a-different-password" });
    const result = await login(database.collect, {
      email: "shared@books.test",
      password: PASSWORD,
    });
    // Only Acme matched, so there is nothing to choose between.
    expect(result.outcome).toBe("mfa_enrollment_required");
  });
});

describe("lockout", () => {
  it("locks after repeated failures and reports when it lifts", async () => {
    await addUser(acme, "lockme@acme.test", "developer");
    for (let i = 0; i < 5; i++) {
      await login(database.collect, { email: "lockme@acme.test", password: "wrong" });
    }
    const result = await login(database.collect, {
      email: "lockme@acme.test",
      password: PASSWORD,
    });
    expect(result.outcome).toBe("locked_out");
    if (result.outcome === "locked_out") {
      expect(result.lockedUntil.getTime()).toBeGreaterThan(Date.now());
    }
  });

  it("admits the correct password once the lock lifts", async () => {
    await addUser(acme, "unlockme@acme.test", "developer");
    for (let i = 0; i < 5; i++) {
      await login(database.collect, { email: "unlockme@acme.test", password: "wrong" });
    }
    const later = new Date(Date.now() + 20 * 60 * 1000);
    const result = await login(database.collect, {
      email: "unlockme@acme.test",
      password: PASSWORD,
      now: later,
    });
    expect(result.outcome).toBe("success");
  });
});

describe("second factor", () => {
  it("issues a session that cannot yet read anything", async () => {
    const secret = generateTotpSecret();
    const id = await addUser(acme, "mfa@acme.test", "owner", { mfaEnrolled: true });
    await database.query(`UPDATE collect.business_users SET mfa_last_step = NULL WHERE id = $1`, [id]);

    const result = await login(database.collect, { email: "mfa@acme.test", password: PASSWORD });
    expect(result.outcome).toBe("mfa_required");
    if (result.outcome !== "mfa_required") return;

    const check = await verifySession(database.collect, result.session.token);
    expect(check.ok).toBe(true);
    if (check.ok) expect(check.principal.mfaSatisfied).toBe(false);
    // A code is generated here only to show the secret is usable; enrolment
    // wiring is exercised by the MFA tests.
    expect(totpCode(secret)).toMatch(/^\d{6}$/);
  });

  it("requires enrolment for a mandatory role that has none", async () => {
    await addUser(acme, "newowner@acme.test", "owner");
    const result = await login(database.collect, {
      email: "newowner@acme.test",
      password: PASSWORD,
    });
    expect(result.outcome).toBe("mfa_enrollment_required");
  });

  it("rotates the token when the second factor is satisfied", async () => {
    // A session identifier surviving an elevation of privilege is session
    // fixation: an attacker who plants a known pre-authentication token then
    // holds a fully-authenticated session once the victim signs in.
    await addUser(acme, "rotate@acme.test", "owner", { mfaEnrolled: true });
    const result = await login(database.collect, {
      email: "rotate@acme.test",
      password: PASSWORD,
    });
    expect(result.outcome).toBe("mfa_required");
    if (result.outcome !== "mfa_required") return;

    const original = result.session.token;
    const rotated = await completeMfa(database.collect, { sessionId: (await sessionIdFor(original))! });
    expect(rotated).not.toBeNull();
    expect(rotated!.token).not.toBe(original);

    // The old token is dead the instant the new one exists.
    const oldCheck = await verifySession(database.collect, original);
    expect(oldCheck.ok).toBe(false);

    const newCheck = await verifySession(database.collect, rotated!.token);
    expect(newCheck.ok).toBe(true);
    if (newCheck.ok) expect(newCheck.principal.mfaSatisfied).toBe(true);
  });
});

async function sessionIdFor(token: string): Promise<number | null> {
  const result = await verifySession(database.collect, token);
  return result.ok ? result.principal.sessionId : null;
}

describe("session lifecycle", () => {
  it("rejects an unknown or missing token", async () => {
    expect((await verifySession(database.collect, null)).ok).toBe(false);
    expect((await verifySession(database.collect, "")).ok).toBe(false);
    const unknown = await verifySession(database.collect, "not-a-real-token");
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.reason).toBe("unknown");
  });

  it("stores only a hash of the token", async () => {
    const id = await addUser(acme, "hashed@acme.test", "developer");
    const issued = await createSession(database.collect, {
      businessId: acme,
      businessUserId: id,
      mfaSatisfied: true,
    });
    const rows = await database.query<{ token_hash: string }>(
      `SELECT token_hash FROM collect.business_sessions WHERE public_id = $1`,
      [issued.publicId],
    );
    expect(rows[0]!.token_hash).not.toContain(issued.token);
    expect(rows[0]!.token_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("expires on the idle clock", async () => {
    const id = await addUser(acme, "idle@acme.test", "developer");
    const issued = await createSession(database.collect, {
      businessId: acme,
      businessUserId: id,
      mfaSatisfied: true,
    });
    const later = new Date(Date.now() + SESSION_IDLE_MS + 1000);
    const result = await verifySession(database.collect, issued.token, later);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("expired");
  });

  it("cannot be renewed past the absolute ceiling", async () => {
    // Otherwise an actively used session lives forever, and so does a stolen one.
    const id = await addUser(acme, "ceiling@acme.test", "developer");
    const issued = await createSession(database.collect, {
      businessId: acme,
      businessUserId: id,
      mfaSatisfied: true,
    });
    const sessionId = (await sessionIdFor(issued.token))!;
    await touchSession(database.collect, sessionId, new Date(Date.now() + SESSION_ABSOLUTE_MS - 1000));

    const rows = await database.query<{ expires_at: string; absolute_expires_at: string }>(
      `SELECT expires_at, absolute_expires_at FROM collect.business_sessions WHERE id = $1`,
      [sessionId],
    );
    expect(new Date(rows[0]!.expires_at).getTime()).toBeLessThanOrEqual(
      new Date(rows[0]!.absolute_expires_at).getTime(),
    );
  });

  it("stops working once revoked", async () => {
    const id = await addUser(acme, "revoke@acme.test", "developer");
    const issued = await createSession(database.collect, {
      businessId: acme,
      businessUserId: id,
      mfaSatisfied: true,
    });
    await revokeSession(database.collect, (await sessionIdFor(issued.token))!, "signed out");
    const result = await verifySession(database.collect, issued.token);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("revoked");
  });

  it("stops working when the member is disabled, without waiting for expiry", async () => {
    // The path that matters when someone leaves a company.
    const id = await addUser(acme, "offboard@acme.test", "developer");
    const issued = await createSession(database.collect, {
      businessId: acme,
      businessUserId: id,
      mfaSatisfied: true,
    });
    await database.query(`UPDATE collect.business_users SET status = 'disabled' WHERE id = $1`, [id]);
    const result = await verifySession(database.collect, issued.token);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("user_disabled");
  });

  it("retires every session issued before a password change", async () => {
    // Otherwise changing a password after a suspected compromise accomplishes
    // nothing, because the attacker's session keeps working.
    const id = await addUser(acme, "changed@acme.test", "developer");
    const issued = await createSession(database.collect, {
      businessId: acme,
      businessUserId: id,
      mfaSatisfied: true,
    });
    await database.query(
      `UPDATE collect.business_users SET password_changed_at = now() + interval '1 second' WHERE id = $1`,
      [id],
    );
    const result = await verifySession(database.collect, issued.token);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("password_changed");
  });

  it("revokes every live session for a user at once", async () => {
    const id = await addUser(acme, "allsessions@acme.test", "developer");
    const tokens = await Promise.all(
      [1, 2, 3].map(() =>
        createSession(database.collect, {
          businessId: acme,
          businessUserId: id,
          mfaSatisfied: true,
        }),
      ),
    );
    const revoked = await revokeAllSessionsForUser(database.collect, id, "password reset");
    expect(revoked).toBe(3);
    for (const issued of tokens) {
      expect((await verifySession(database.collect, issued.token)).ok).toBe(false);
    }
  });
});

describe("building an actor from a session", () => {
  it("carries the role and MFA state", async () => {
    const id = await addUser(acme, "actor@acme.test", "finance", { mfaEnrolled: true });
    const issued = await createSession(database.collect, {
      businessId: acme,
      businessUserId: id,
      mfaSatisfied: true,
    });
    const check = await verifySession(database.collect, issued.token);
    expect(check.ok).toBe(true);
    if (!check.ok) return;

    const actor = actorFor(check.principal, "sandbox");
    expect(actor).toMatchObject({
      kind: "business_user",
      businessId: acme,
      role: "finance",
      environment: "sandbox",
      mfaSatisfied: true,
    });
  });

  it("refuses a production actor until the business is enabled for live access", async () => {
    // The environment is chosen per request, so a toggle in the UI must not be the
    // thing that grants live access.
    const id = await addUser(acme, "notlive@acme.test", "owner", { mfaEnrolled: true });
    const issued = await createSession(database.collect, {
      businessId: acme,
      businessUserId: id,
      mfaSatisfied: true,
    });
    const check = await verifySession(database.collect, issued.token);
    if (!check.ok) throw new Error("expected a valid session");
    expect(() => actorFor(check.principal, "production")).toThrow(/not enabled for live access/);
    expect(() => actorFor(check.principal, "sandbox")).not.toThrow();
  });
});
