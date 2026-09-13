/**
 * The admin authentication boundary.
 *
 * The finding these pin: admin two-factor authentication was one-factor. Both OTP
 * routes resolved the caller as
 *
 *     getUserId(req) || req.body?.userId || req.headers["x-user-id"]
 *
 * with a comment saying it was "safe because we verify the user is an admin via DB
 * lookup below". The lookup establishes that the NAMED ACCOUNT is an admin. It
 * establishes nothing about the caller. So knowing an administrator's user id was
 * enough to have an OTP sent to their mailbox and then guess six digits — and a
 * correct guess minted an eight-hour admin bearer token. Requesting a fresh OTP
 * reset the five-attempt counter, so the guessing budget was effectively unbounded
 * per IP window.
 */
import fs from "fs";
import path from "path";

import { describe, it, expect, afterEach } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const SRC = path.resolve(__dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

const ORIGINAL_ENV = { ...process.env };
afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

const STRONG_SECRET = "a-strong-session-secret-of-adequate-length";

const {
  issueAdminToken,
  verifyAdminToken,
  issueAdminChallengeToken,
  verifyAdminChallengeToken,
  ADMIN_CHALLENGE_TTL_MS,
  ADMIN_TOKEN_TTL_MS,
} = await import("../admin-token.js");

describe("admin token types are not interchangeable", () => {
  it("will not accept a password-step challenge as an admin session token", () => {
    process.env.SESSION_SECRET = STRONG_SECRET;
    const challenge = issueAdminChallengeToken("admin-1")!;
    expect(challenge).toBeTruthy();
    // A challenge proves only "this caller knew the password". Accepting it as the
    // post-2FA bearer token would let the OTP step be skipped in the other
    // direction — password only, no second factor.
    expect(verifyAdminToken(challenge)).toBeNull();
    expect(verifyAdminChallengeToken(challenge)?.userId).toBe("admin-1");
  });

  it("will not accept an admin session token as a password-step challenge", () => {
    process.env.SESSION_SECRET = STRONG_SECRET;
    const session = issueAdminToken("admin-1")!;
    expect(verifyAdminChallengeToken(session)).toBeNull();
    expect(verifyAdminToken(session)?.userId).toBe("admin-1");
  });

  it("rejects a token whose purpose has been edited", () => {
    process.env.SESSION_SECRET = STRONG_SECRET;
    const challenge = issueAdminChallengeToken("admin-1")!;
    const [id, exp, , sig] = challenge.split(".");
    // Swapping the purpose invalidates the signature, because purpose is signed.
    const forged = `${id}.${exp}.admin-session.${sig}`;
    expect(verifyAdminToken(forged)).toBeNull();
    expect(verifyAdminChallengeToken(forged)).toBeNull();
  });
});

describe("admin token integrity", () => {
  it("refuses to mint without an adequately strong secret", () => {
    process.env.SESSION_SECRET = "short";
    expect(issueAdminToken("admin-1")).toBeNull();
    expect(issueAdminChallengeToken("admin-1")).toBeNull();
  });

  it("refuses to verify when the secret is absent", () => {
    process.env.SESSION_SECRET = STRONG_SECRET;
    const token = issueAdminToken("admin-1")!;
    delete process.env.SESSION_SECRET;
    expect(verifyAdminToken(token)).toBeNull();
  });

  it("rejects a tampered user id", () => {
    process.env.SESSION_SECRET = STRONG_SECRET;
    const token = issueAdminToken("admin-1")!;
    const parts = token.split(".");
    parts[0] = Buffer.from("someone-else", "utf8").toString("base64url");
    expect(verifyAdminToken(parts.join("."))).toBeNull();
  });

  it("rejects an extended expiry, because expiry is inside the signature", () => {
    process.env.SESSION_SECRET = STRONG_SECRET;
    const token = issueAdminToken("admin-1")!;
    const parts = token.split(".");
    parts[1] = String(Date.now() + 10 * 365 * 24 * 3600_000);
    expect(verifyAdminToken(parts.join("."))).toBeNull();
  });

  it("expires the challenge quickly and the session token in 8 hours", () => {
    process.env.SESSION_SECRET = STRONG_SECRET;
    const now = Date.now();
    const challenge = issueAdminChallengeToken("admin-1", now)!;
    const session = issueAdminToken("admin-1", now)!;

    expect(ADMIN_CHALLENGE_TTL_MS).toBe(10 * 60 * 1000);
    expect(ADMIN_TOKEN_TTL_MS).toBe(8 * 60 * 60 * 1000);

    expect(verifyAdminChallengeToken(challenge, now + ADMIN_CHALLENGE_TTL_MS - 1)).not.toBeNull();
    expect(verifyAdminChallengeToken(challenge, now + ADMIN_CHALLENGE_TTL_MS)).toBeNull();
    expect(verifyAdminToken(session, now + ADMIN_TOKEN_TTL_MS - 1)).not.toBeNull();
    expect(verifyAdminToken(session, now + ADMIN_TOKEN_TTL_MS)).toBeNull();
  });

  it("rejects malformed input without throwing", () => {
    process.env.SESSION_SECRET = STRONG_SECRET;
    for (const bad of ["", "a", "a.b", "a.b.c", "....", "a.b.c.d.e"]) {
      expect(verifyAdminToken(bad)).toBeNull();
      expect(verifyAdminChallengeToken(bad)).toBeNull();
    }
    expect(verifyAdminToken(undefined)).toBeNull();
  });
});

describe("the OTP routes require the password factor", () => {
  const routes = read("routes/routes.ts");

  it("no longer accepts a caller-supplied user id as identity", () => {
    // This is the bypass. Both routes read it, and `otp/verify` minted an 8-hour
    // admin bearer token on success.
    expect(routes).not.toContain('getUserId(req) || req.body?.userId || req.headers["x-user-id"]');
  });

  it("resolves the subject only from a session or a signed challenge", () => {
    expect(routes).toContain("const resolveAdminOtpSubject = (req: any): string | null => {");
    expect(routes).toContain("verifyAdminChallengeToken(");
    const sendIdx = routes.indexOf('app.post("/api/admin/otp/send"');
    const verifyIdx = routes.indexOf('app.post("/api/admin/otp/verify"');
    expect(routes.slice(sendIdx, sendIdx + 900)).toContain("resolveAdminOtpSubject(req)");
    expect(routes.slice(verifyIdx, verifyIdx + 900)).toContain("resolveAdminOtpSubject(req)");
  });

  it("records an attempt that arrives with no proven first factor", () => {
    const sendIdx = routes.indexOf('app.post("/api/admin/otp/send"');
    expect(routes.slice(sendIdx, sendIdx + 900)).toContain('logSecurityEvent("admin_suspicious"');
  });

  it("issues the challenge only to admins, from the password login path", () => {
    const auth = read("localAuth.ts");
    expect(auth).toContain(
      "user.isAdmin || user.isSuperAdmin ? issueAdminChallengeToken(user.id) : null",
    );
  });
});

describe("the admin bearer token is not left lying around in the browser", () => {
  const WEB = path.resolve(__dirname, "../../../pulsepay-web/src");
  /*
   * Comments are stripped, because these assertions are about CODE. A docblock that
   * explains why the customer stub deliberately carries no bearer token necessarily
   * names the header it is not sending, and that prose should not read as a violation.
   */
  const webRead = (rel: string) =>
    fs
      .readFileSync(path.join(WEB, rel), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");

  it("is read from sessionStorage only", () => {
    // localStorage kept an 8-hour admin credential across browser restarts, long
    // after the console was closed, readable by any script on the origin.
    /*
     * The bearer-token plumbing moved out of the shared query client into
     * `lib/adminHeaders.admin.ts`, which only the admin build imports (via the
     * `@admin-headers` alias). That is what keeps the token, its header name and this
     * storage read out of the customer artifact entirely rather than merely out of its
     * execution path.
     */
    // The console now carries the STAFF bearer (X-Staff-Token), stored in sessionStorage only.
    const headers = webRead("lib/adminHeaders.admin.ts");
    expect(headers).not.toContain('localStorage.getItem("staffToken")');
    expect(headers).toContain('sessionStorage.getItem("staffToken")');

    // And the customer stand-in must not read any staff token at all.
    const stub = webRead("lib/adminHeaders.customer.ts");
    expect(stub).not.toContain("staffToken");
    expect(stub).not.toContain("X-Staff-Token");
  });

  it("stops sending X-User-ID, which the backend does not accept as identity", () => {
    expect(webRead("lib/adminHeaders.admin.ts")).not.toContain('headers["X-User-ID"]');
  });

  it("no longer asks /api/admin/session about an arbitrary user id", () => {
    for (const rel of ["AdminApp.tsx", "pages/Admin.tsx", "pages/AdminLogin.tsx"]) {
      expect(webRead(rel), `${rel} still passes ?userId= to /api/admin/session`).not.toMatch(
        /admin\/session\$\{[^}]*userId/,
      );
    }
  });
});
