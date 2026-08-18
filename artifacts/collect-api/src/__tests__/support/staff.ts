/**
 * Test harness for platform staff.
 *
 * Signing in as staff takes three round trips by design — password, then a TOTP
 * code, and the token rotates in between — so doing it by hand in every test would
 * be noise that obscures what each test is actually asserting. These helpers do it
 * properly rather than shortcutting it: `signInStaff` really posts a password,
 * really computes a TOTP code, and really follows the cookie rotation, so a
 * regression anywhere in that flow fails the tests that depend on it.
 *
 * There is deliberately NO helper that fabricates an authorized session by writing
 * `mfa_satisfied = true` straight into the table. Every test that holds a usable
 * staff session got it the way a real operator would.
 */
import { sql } from "drizzle-orm";
import { STAFF_SESSION_COOKIE_NAME } from "../../admin/staffSessions.js";
import { createStaffMember } from "../../admin/staffLogin.js";
import { encryptSecret } from "../../crypto/secrets.js";
import { generateTotpSecret, totpCode } from "../../auth/totp.js";
import { invalidateStaffMatrix, type StaffRole } from "../../rbac/staffPermissions.js";
import type { TestDatabase } from "./database.js";
import { TEST_ENCRYPTION_KEY, type TestApp } from "./http.js";

/** Satisfies `checkPassword`: long enough, mixed, not in the deny-list. */
export const STAFF_PASSWORD = "Platform-Staff-Passphrase-9174";

let sequence = 0;

export interface SeededStaff {
  readonly staffId: number;
  readonly publicId: string;
  readonly email: string;
  readonly password: string;
  readonly role: StaffRole;
  /** The base32 TOTP secret, so a test can compute a valid code. */
  readonly totpSecret: string;
}

/**
 * Create an active staff member with a second factor already enrolled.
 *
 * Enrolment is written directly here — the secret sealed with the same
 * `encryptSecret` the application uses — because the enrolment FLOW has its own
 * tests and re-running it for every fixture would make each suite slower for no
 * additional coverage. Everything after enrolment (password check, code
 * verification, rotation, expiry) still goes through the real code paths.
 */
export async function seedStaff(
  database: TestDatabase,
  options: { readonly role: StaffRole; readonly email?: string; readonly password?: string } ,
): Promise<SeededStaff> {
  sequence += 1;
  const email = options.email ?? `staff-${sequence}-${Date.now()}@pulsepay.test`;
  const password = options.password ?? STAFF_PASSWORD;

  const created = await createStaffMember(database.collect, {
    email,
    fullName: `Test ${options.role} ${sequence}`,
    password,
    role: options.role,
    createdBy: "test",
  });

  if (!created.ok) {
    throw new Error(`seedStaff failed: ${created.reason} ${created.detail ?? ""}`);
  }

  const totpSecret = generateTotpSecret();
  const sealed = encryptSecret(totpSecret, "mfa_secret", TEST_ENCRYPTION_KEY);

  await database.collect.withService(async ({ tx }) => {
    await tx.execute(sql`
      UPDATE collect.platform_staff
         SET mfa_secret_enc = ${sealed}, mfa_enrolled_at = now()
       WHERE id = ${created.staffId}
    `);
  });

  // The matrix is cached for a minute; a suite that seeds roles across tests would
  // otherwise read a stale one.
  invalidateStaffMatrix();

  return {
    staffId: created.staffId,
    publicId: created.publicId,
    email,
    password,
    role: options.role,
    totpSecret,
  };
}

function cookieFrom(response: { readonly headers: Record<string, string> }): string {
  const raw = response.headers["set-cookie"];
  if (!raw) throw new Error("Expected a set-cookie header on the staff auth response.");
  const match = new RegExp(`${STAFF_SESSION_COOKIE_NAME}=([^;]*)`).exec(raw);
  if (!match?.[1]) throw new Error(`No ${STAFF_SESSION_COOKIE_NAME} in: ${raw}`);
  return match[1];
}

/** The header a staff-authenticated request needs. */
export function staffCookie(token: string): Record<string, string> {
  return { cookie: `${STAFF_SESSION_COOKIE_NAME}=${token}` };
}

/**
 * The password half of sign-in, returning the HALF-AUTHENTICATED token.
 *
 * Exposed separately because several tests need exactly this state: a session that
 * has proven a password and nothing else, which must hold no permission at all.
 */
export async function signInStaffPassword(
  app: TestApp,
  staff: SeededStaff,
  origin?: string,
): Promise<string> {
  const response = await app.send("POST", "/v1/admin/auth/login", {
    origin,
    body: { email: staff.email, password: staff.password },
  });
  if (response.status !== 200) {
    throw new Error(`staff login failed: ${response.status} ${JSON.stringify(response.body)}`);
  }
  return cookieFrom(response as { headers: Record<string, string> });
}

/**
 * Complete sign-in: password, then a real TOTP code, following the token rotation.
 *
 * Returns the FULLY authorized token. Note that the returned value is the rotated
 * one — a test that kept the half-authenticated token and expected it to keep
 * working would be testing for a session-fixation vulnerability.
 */
export async function signInStaff(
  app: TestApp,
  staff: SeededStaff,
  options: { readonly database: TestDatabase; readonly origin?: string; readonly now?: Date },
): Promise<string> {
  /*
   * Clear the replay marker first.
   *
   * A TOTP step lasts 30 seconds and `mfa_last_step` makes each code single-use, so
   * a fixture signed in twice inside one window is — correctly — refused as a
   * replay. Real operators do not sign in eight times in half a minute; test suites
   * do. Clearing the marker here keeps that artefact out of every test's way.
   *
   * This does NOT weaken the replay coverage: `adminAuth.test.ts` asserts the
   * defence directly, driving the MFA route itself rather than going through this
   * helper. Everything else in the flow — the password check, the code
   * verification, the token rotation — still runs for real.
   */
  await options.database.collect.withService(async ({ tx }) => {
    await tx.execute(sql`
      UPDATE collect.platform_staff SET mfa_last_step = NULL WHERE id = ${staff.staffId}
    `);
  });

  const halfToken = await signInStaffPassword(app, staff, options.origin);

  const code = totpCode(staff.totpSecret, {
    now: Math.floor((options.now ?? new Date()).getTime() / 1000),
  });

  const response = await app.send("POST", "/v1/admin/auth/mfa", {
    origin: options.origin,
    headers: staffCookie(halfToken),
    body: { code },
  });

  if (response.status !== 200) {
    throw new Error(`staff MFA failed: ${response.status} ${JSON.stringify(response.body)}`);
  }
  return cookieFrom(response as { headers: Record<string, string> });
}

/** A valid code for the moment, for tests that drive the MFA routes directly. */
export function staffTotpCode(staff: SeededStaff, now: Date = new Date()): string {
  return totpCode(staff.totpSecret, { now: Math.floor(now.getTime() / 1000) });
}
