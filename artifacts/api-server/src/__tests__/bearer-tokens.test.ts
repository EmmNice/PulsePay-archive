/**
 * The mobile access token — what it asserts, and every way it must refuse.
 *
 * See bearerTokens.ts for the design. The short version: the native app cannot hold a
 * credential in an `HttpOnly` envelope the way a browser can, so its long-lived half
 * is split from the value it presents on every request. This file pins the properties
 * that make the presented half safe to accept.
 */
import { describe, it, expect, beforeAll } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.SESSION_SECRET = "a".repeat(48);

const {
  ACCESS_TOKEN_TTL_MS,
  REFRESH_TOKEN_TTL_MS,
  bearerTokenFromHeader,
  generateFamilyId,
  generateRefreshToken,
  hashRefreshToken,
  issueAccessToken,
  verifyAccessToken,
} = await import("../bearerTokens.js");

const { issueAdminToken } = await import("../admin-token.js");

const claims = { userId: "user-1", sessionId: "sess-abc", familyId: "fam-xyz" };

describe("access token lifetimes", () => {
  it("is short — fifteen minutes", () => {
    expect(ACCESS_TOKEN_TTL_MS).toBe(15 * 60 * 1000);
  });

  it("pairs with a thirty-day refresh token, matching the absolute session cap", () => {
    expect(REFRESH_TOKEN_TTL_MS).toBe(30 * 24 * 60 * 60 * 1000);
  });

  it("is very much shorter than the refresh token — that asymmetry IS the design", () => {
    expect(ACCESS_TOKEN_TTL_MS).toBeLessThan(REFRESH_TOKEN_TTL_MS / 100);
  });
});

describe("mint and verify", () => {
  it("round-trips the claims it was minted with", () => {
    const issued = issueAccessToken(claims, 1_000_000);
    expect(issued).not.toBeNull();

    const result = verifyAccessToken(issued!.token, 1_000_000);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.claims.userId).toBe("user-1");
    expect(result.claims.sessionId).toBe("sess-abc");
    expect(result.claims.familyId).toBe("fam-xyz");
  });

  it("carries the session id, which is what makes the session hydratable", () => {
    // Without this the token could not name a session, and the whole design — one
    // authenticated path, every existing gate still reading req.session — collapses.
    const issued = issueAccessToken(claims, 0);
    const result = verifyAccessToken(issued!.token, 0);
    expect(result.ok && result.claims.sessionId).toBe("sess-abc");
  });

  it("expires exactly one TTL after minting", () => {
    const issued = issueAccessToken(claims, 5_000)!;
    expect(issued.expiresAt).toBe(5_000 + ACCESS_TOKEN_TTL_MS);
    expect(verifyAccessToken(issued.token, issued.expiresAt - 1).ok).toBe(true);
  });

  it("refuses at the expiry instant, not merely after it", () => {
    const issued = issueAccessToken(claims, 0)!;
    const result = verifyAccessToken(issued.token, issued.expiresAt);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("expired");
  });

  it("reports expiry distinctly from invalidity, because the client acts differently", () => {
    // `expired` means "go and refresh"; anything else means the token was never ours
    // and refreshing on it would be a pointless loop.
    const issued = issueAccessToken(claims, 0)!;
    expect(verifyAccessToken(issued.token, 10 ** 15)).toEqual({
      ok: false,
      reason: "expired",
    });
  });

  it("refuses a token with no claims to make", () => {
    expect(issueAccessToken({ ...claims, userId: "" })).toBeNull();
    expect(issueAccessToken({ ...claims, sessionId: "" })).toBeNull();
    expect(issueAccessToken({ ...claims, familyId: "" })).toBeNull();
  });
});

describe("tampering", () => {
  it("rejects an altered signature", () => {
    const issued = issueAccessToken(claims, 0)!;
    const parts = issued.token.split(".");
    parts[6] = "not-the-signature";
    const result = verifyAccessToken(parts.join("."), 0);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("bad_signature");
  });

  it("rejects a re-pointed session id — a client cannot name a session it was not issued", () => {
    const issued = issueAccessToken(claims, 0)!;
    const parts = issued.token.split(".");
    parts[2] = Buffer.from("somebody-elses-session", "utf8").toString("base64url");
    expect(verifyAccessToken(parts.join("."), 0).ok).toBe(false);
  });

  it("rejects a re-pointed user id", () => {
    const issued = issueAccessToken(claims, 0)!;
    const parts = issued.token.split(".");
    parts[1] = Buffer.from("victim", "utf8").toString("base64url");
    expect(verifyAccessToken(parts.join("."), 0).ok).toBe(false);
  });

  it("cannot have its expiry extended — the expiry is inside the signature", () => {
    const issued = issueAccessToken(claims, 0)!;
    const parts = issued.token.split(".");
    parts[4] = String(10 ** 15);
    const result = verifyAccessToken(parts.join("."), 10 ** 14);
    expect(result.ok).toBe(false);
    // Reported as a bad signature rather than as expired, because the signature is
    // checked BEFORE the expiry is read. An attacker-supplied number must never be
    // the thing that decides "expired", which is the answer that invites a refresh.
    if (!result.ok) expect(result.reason).toBe("bad_signature");
  });

  it("rejects a malformed token without throwing", () => {
    for (const bad of ["", "x", "a.b.c", "a.b.c.d.e.f", "....."]) {
      expect(() => verifyAccessToken(bad, 0)).not.toThrow();
      expect(verifyAccessToken(bad, 0).ok).toBe(false);
    }
  });
});

describe("audience separation", () => {
  /*
   * The admin bearer token and the customer access token are both `Authorization:
   * Bearer` values signed with the SAME SESSION_SECRET. Without a purpose bound into
   * each signature, one would verify as the other — and the admin token names a user
   * id, so an admin token accepted as a customer access token would be a session.
   */
  it("does not accept an admin token as a customer access token", () => {
    const adminToken = issueAdminToken("user-1");
    expect(adminToken).toBeTruthy();
    expect(verifyAccessToken(adminToken!, Date.now()).ok).toBe(false);
  });

  it("declares its own purpose, so it cannot be replayed into another audience", () => {
    const issued = issueAccessToken(claims, 0)!;
    expect(issued.token.split(".")[5]).toBe("mobile-access");
  });

  it("refuses a token whose purpose has been rewritten", () => {
    const issued = issueAccessToken(claims, 0)!;
    const parts = issued.token.split(".");
    parts[5] = "admin-session";
    expect(verifyAccessToken(parts.join("."), 0).ok).toBe(false);
  });

  it("is versioned, so a format change is detectable rather than ambiguous", () => {
    const issued = issueAccessToken(claims, 0)!;
    expect(issued.token.startsWith("v1.")).toBe(true);
  });
});

describe("no secret, no tokens", () => {
  it("refuses to mint or verify without an adequate SESSION_SECRET", () => {
    const original = process.env.SESSION_SECRET;
    try {
      process.env.SESSION_SECRET = "too-short";
      expect(issueAccessToken(claims)).toBeNull();
      const result = verifyAccessToken("anything", 0);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toBe("no_secret");
    } finally {
      process.env.SESSION_SECRET = original;
    }
  });

  it("reads the secret at call time, so a test can set it and a boot order cannot bake it in", () => {
    const original = process.env.SESSION_SECRET;
    try {
      process.env.SESSION_SECRET = "b".repeat(48);
      const issued = issueAccessToken(claims, 0)!;
      // Minted under the second secret, so it must NOT verify under the first.
      process.env.SESSION_SECRET = original;
      expect(verifyAccessToken(issued.token, 0).ok).toBe(false);
    } finally {
      process.env.SESSION_SECRET = original;
    }
  });
});

describe("reading the Authorization header", () => {
  it("accepts a bearer token, case-insensitively on the scheme", () => {
    expect(bearerTokenFromHeader("Bearer abc")).toBe("abc");
    expect(bearerTokenFromHeader("bearer abc")).toBe("abc");
    expect(bearerTokenFromHeader("BEARER abc")).toBe("abc");
    expect(bearerTokenFromHeader("Bearer   abc")).toBe("abc");
  });

  it("ignores Basic, which on this server belongs to the 9PSB webhooks", () => {
    // `verifyPsbBasicAuth` in security.ts reads the same header. Matching loosely here
    // would have this module inspecting somebody else's credential.
    expect(bearerTokenFromHeader("Basic dXNlcjpwYXNz")).toBeNull();
  });

  it("ignores absent, empty and non-string headers", () => {
    expect(bearerTokenFromHeader(undefined)).toBeNull();
    expect(bearerTokenFromHeader("")).toBeNull();
    expect(bearerTokenFromHeader("Bearer")).toBeNull();
    expect(bearerTokenFromHeader("Bearer ")).toBeNull();
    expect(bearerTokenFromHeader(42)).toBeNull();
    expect(bearerTokenFromHeader({})).toBeNull();
  });

  it("takes the first value when a header arrives repeated", () => {
    expect(bearerTokenFromHeader(["Bearer first", "Bearer second"])).toBe("first");
  });
});

describe("refresh token material", () => {
  it("is stored as a digest, never as the token", () => {
    const token = generateRefreshToken();
    const digest = hashRefreshToken(token);
    expect(digest).not.toBe(token);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("hashes deterministically, so a presented token can be looked up", () => {
    const token = generateRefreshToken();
    expect(hashRefreshToken(token)).toBe(hashRefreshToken(token));
  });

  it("separates different tokens", () => {
    expect(hashRefreshToken("abc")).not.toBe(hashRefreshToken("abd"));
  });

  it("mints unpredictable tokens of a useful length", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i += 1) {
      const token = generateRefreshToken();
      // 32 bytes base64url — no padding, url-safe alphabet only.
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(seen.has(token)).toBe(false);
      seen.add(token);
    }
  });

  it("mints unique family ids", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i += 1) {
      const id = generateFamilyId();
      expect(seen.has(id)).toBe(false);
      seen.add(id);
    }
  });
});
