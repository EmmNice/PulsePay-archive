/**
 * Authorisation gaps found sweeping every route that takes an identifier.
 *
 * The customer-facing surface scopes ownership in the WHERE clause almost
 * everywhere. These are the places it did not, plus three admin-boundary defects
 * found in the same pass.
 *
 * 1. POST /api/kyc/verify-otp destroyed another customer's identity session.
 *    The handler looked the session up by `transactionRef` alone, and the expiry
 *    branch — which sets status EXPIRED and nulls the encrypted BVN, date of birth
 *    and phone — ran BEFORE the `pending.userId !== userId` check, keyed on the
 *    row owner. One request with somebody else's reference wiped their in-flight
 *    verification and forced them to start over. The check that existed to prevent
 *    exactly this sat one branch too late to do so.
 *
 * 2. GET /api/admin/session renewed the admin session it was asked to report on.
 *    It set `adminLastActivity = Date.now()` and re-armed the eight-hour OTP
 *    window on every call, and the admin console polls it — so the 30-minute
 *    inactivity timeout in isAdminMiddleware could never fire. The timeout read
 *    correctly in review and was unreachable in practice.
 *
 * 3. GET /api/admin/provider-float was the only finance route without
 *    isAdminMiddleware, so it skipped the admin OTP window and the idle timeout
 *    while returning total customer liability and the float position.
 *
 * 4. POST /api/admin/invites/accept checked `usedAt` and set it twenty lines and
 *    one bcrypt hash later, so two accepts posted together both won. And it
 *    overwrote the password of an existing account, which made an invitation a
 *    password-reset primitive against any customer whose address was invited.
 *
 * 5. POST /api/wallet/fund-card/verify guarded reference ownership with
 *    `if (ownerUserId && ownerUserId !== userId)` — optional by construction.
 *
 * 6. GET /api/cards/:cardId/transactions was the one card route that checked
 *    ownership after the read, and the one that answered 403 rather than 404.
 *
 * 7. POST /api/support/guest let the client choose the session id that is the only
 *    secret protecting a guest thread.
 */
import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const SRC = path.resolve(__dirname, "..");

/** Source with comments stripped — the fixes are explained in prose that quotes
 *  the shapes these assertions forbid. */
// The `/*` must start a line: routes.ts contains a line comment mentioning the
// route pattern "/api/admin/invites/*", and matching that as a comment opener
// swallows 130 lines of real code.
const read = (rel: string) =>
  fs
    .readFileSync(path.join(SRC, rel), "utf8")
    .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "")
    .replace(/^[ \t]*\/\/.*$/gm, "");

const routes = read("routes/routes.ts");

/** The body of a route handler, from its registration to the closing `});`. */
function handler(marker: string): string {
  const at = routes.indexOf(marker);
  expect(at, `route not found: ${marker}`).toBeGreaterThan(-1);
  const rest = routes.slice(at);
  return rest.slice(0, rest.indexOf("\n  });"));
}

describe("KYC OTP verification cannot touch another customer's session", () => {
  const body = handler('app.post("/api/kyc/verify-otp"');

  it("decides ownership before anything is written", () => {
    const ownership = body.indexOf("pending.userId !== userId");
    const wipe = body.indexOf('status: "EXPIRED"');
    expect(ownership).toBeGreaterThan(-1);
    expect(wipe).toBeGreaterThan(-1);
    expect(ownership, "the ownership check must precede the expiry write").toBeLessThan(wipe);
  });

  it("only ever clears a session the caller owns", () => {
    expect(body).toContain("if (pending && !notOurs)");
  });

  it("answers a foreign reference exactly like an unknown one", () => {
    // 410 for both. Answering 403 for one and 410 for the other confirmed that a
    // given reference was real and belonged to somebody else.
    expect(body).toContain("if (!pending || notOurs ||");
    expect(body).not.toContain('res.status(403).json({ message: "Forbidden" })');
  });

  it("still records the attempt", () => {
    expect(body).toContain('logSecurityEvent("idor_attempt"');
  });
});

describe("the admin idle timeout is reachable", () => {
  it("GET /api/admin/session reports state without renewing it", () => {
    const body = handler('app.get("/api/admin/session"');
    expect(body).not.toContain("adminLastActivity = Date.now()");
    expect(body).not.toContain("adminVerifiedMap.set(");
  });

  it("only isAdminMiddleware records admin activity", () => {
    // Two writes, both inside isAdminMiddleware (the super-admin short-circuit and
    // the regular path), plus the one in /api/admin/otp/verify that starts the
    // session. Anything else re-arms the timeout from a route that is not work.
    const writes = routes.match(/adminLastActivity = Date\.now\(\)/g) ?? [];
    expect(writes.length).toBe(3);
    const otpVerifyAt = routes.indexOf('app.post("/api/admin/otp/verify"');
    const middlewareEnd = routes.indexOf("const isSuperAdminMiddleware");
    let searchFrom = 0;
    const positions: number[] = [];
    for (const _ of writes) {
      const at = routes.indexOf("adminLastActivity = Date.now()", searchFrom);
      positions.push(at);
      searchFrom = at + 1;
    }
    // Two before the middleware definitions end, one inside otp/verify.
    expect(positions.filter((p) => p < middlewareEnd).length).toBe(2);
    expect(positions.filter((p) => p > otpVerifyAt).length).toBe(1);
  });
});

describe("every finance route sits behind the full admin gate", () => {
  it("no route uses a role middleware without isAdminMiddleware", () => {
    const roleMiddleware = [
      "isFinanceAdminMiddleware",
      "isCardAdminMiddleware",
      "isSupportAdminMiddleware",
    ];
    for (const line of routes.split("\n")) {
      if (!line.trimStart().startsWith("app.")) continue;
      const usesRole = roleMiddleware.find((m) => line.includes(`${m},`) || line.includes(`${m} `));
      if (!usesRole) continue;
      expect(line, `${usesRole} without isAdminMiddleware: ${line.trim().slice(0, 110)}`).toContain(
        "isAdminMiddleware",
      );
    }
  });
});

describe("an admin invitation cannot be replayed or used to steal an account", () => {
  const body = handler('app.post("/api/admin/invites/accept"');

  it("claims the token with one conditional UPDATE", () => {
    expect(body).toContain("UPDATE admin_invites");
    expect(body).toContain("SET used_at = now()");
    expect(body).toContain("AND used_at IS NULL");
    // The old shape: read, hash, then mark used.
    expect(body).not.toContain("if (invite.usedAt)");
    expect(body).not.toContain("set({ usedAt: new Date() })");
  });

  it("does not overwrite the password of an account that has one", () => {
    expect(body).toContain("const needsPassword = !existingUser.passwordHash;");
    expect(body).not.toContain("set({ passwordHash, ...roleFlags, firstName: cleanFirst");
  });

  it("records the privilege grant against an existing account", () => {
    expect(body).toContain('logSecurityEvent("admin_privilege_bootstrapped"');
  });

  it("gives one answer for unknown, expired and already-used tokens", () => {
    expect(body).not.toContain('res.status(404)');
  });
});

describe("a card payment reference must be provably the caller's", () => {
  const body = handler('app.post("/api/wallet/fund-card/verify"');

  it("no longer makes the ownership check conditional on the metadata existing", () => {
    expect(body).not.toContain("if (ownerUserId && ownerUserId !== userId)");
    expect(body).toContain("if (!ownsReference)");
  });

  it("falls back to the fingerprint in the reference we minted ourselves", () => {
    expect(body).toContain("referenceOwnerTag === userId.slice(0, 8)");
  });

  it("reports a provider response that lost our metadata", () => {
    expect(body).toContain('logSecurityEvent("provider_metadata_missing"');
  });
});

describe("card transactions are scoped in SQL like every sibling route", () => {
  const body = handler('app.get("/api/cards/:cardId/transactions"');

  it("puts the owner in the WHERE clause", () => {
    expect(body).toContain("eq(virtualCards.userId, userId)");
    expect(body).not.toContain("card.userId !== userId");
  });

  it("answers 404, matching the anti-enumeration convention", () => {
    expect(body).toContain('res.status(404).json({ message: "Card not found" })');
    expect(body).not.toContain("res.status(403)");
  });
});

describe("a guest support thread is protected by a secret the server chose", () => {
  const body = handler('app.post("/api/support/guest"');

  it("mints the session id from a CSPRNG", () => {
    expect(body).toContain('randomBytes(24).toString("base64url")');
  });

  it("will not accept an id it never issued", () => {
    expect(body).toContain("if (!existing.length)");
    expect(body).toContain('logSecurityEvent("idor_attempt"');
  });

  it("returns the id so the caller can keep using the thread", () => {
    expect(body).toContain("sessionId: thread");
  });
});
