import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const SRC = path.resolve(__dirname, "..");

const read = (rel: string) =>
  fs
    .readFileSync(path.join(SRC, rel), "utf8")
    .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "")
    .replace(/^[ \t]*\/\/.*$/gm, "");

const routes = read("routes/routes.ts");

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

  it("keeps no admin activity on the customer session at all", () => {
    expect(routes).not.toContain("adminLastActivity = Date.now()");
    expect(routes).not.toContain("adminOtpVerified = true");
    expect(routes).toContain("authenticateStaffAdmin(req, res)");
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
