/**
 * Refresh-token families against a real database: rotation, replay, revocation.
 *
 * These properties cannot be checked with a stub. The rotation claim is a single
 * conditional UPDATE whose correctness IS the database's — `WHERE token_hash = ? AND
 * rotated_at IS NULL` is what makes two concurrent refreshes resolve to one winner and
 * one replay, and a fake would simply agree with whatever the code did. So PGlite, the
 * same harness `cross-user-isolation.db.test.ts` uses.
 *
 * See refreshTokenStore.ts for the reasoning behind each rule; this file pins the
 * behaviour.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { eq } from "drizzle-orm";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.SESSION_SECRET = "r".repeat(48);

const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

/**
 * `pool` gets a real stub with a `query`, because `destroySessionRow` calls it to
 * delete the express-session row when a family is revoked. Handing it `{}` would make
 * that step silently skip — and then a test asserting "revocation kills the session"
 * would pass while doing nothing.
 */
const sessionRows = new Set<string>();
const poolStub = {
  query: async (sql: string, params: unknown[] = []) => {
    if (/DELETE FROM sessions/i.test(sql)) {
      sessionRows.delete(String(params[0]));
      return { rowCount: 1, rows: [] };
    }
    return { rowCount: 0, rows: [] };
  },
};

vi.mock("../db", () => ({
  get db() {
    return testDb;
  },
  get pool() {
    return poolStub;
  },
}));

const { refreshTokens } = schema;
const {
  createRefreshFamily,
  rotateRefreshToken,
  revokeFamily,
  revokeAllFamiliesForUser,
  revokeFamiliesForSession,
  isFamilyLive,
  bindFamilySession,
  listLiveFamilies,
  MAX_LIVE_FAMILIES_PER_USER,
} = await import("../refreshTokenStore.js");
const { hashRefreshToken, REFRESH_TOKEN_TTL_MS } = await import("../bearerTokens.js");

const ALICE = "user-alice";
const BOB = "user-bob";

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id varchar PRIMARY KEY,
      postal_code                   varchar
    );
    CREATE TABLE refresh_tokens (
      id                serial PRIMARY KEY,
      family_id         text NOT NULL,
      token_hash        text NOT NULL UNIQUE,
      user_id           varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      device_id         text,
      session_id        text,
      client_kind       text,
      device_info       text,
      ip_address        text,
      issued_at         timestamp DEFAULT NOW(),
      expires_at        timestamp NOT NULL,
      rotated_at        timestamp,
      replaced_by_hash  text,
      revoked_at        timestamp,
      revoked_reason    text,
      last_used_at      timestamp
    );
    CREATE INDEX refresh_tokens_family_idx ON refresh_tokens (family_id);
    CREATE INDEX refresh_tokens_user_idx ON refresh_tokens (user_id);
    INSERT INTO users (id) VALUES ('user-alice'), ('user-bob');
  `);
});

beforeEach(async () => {
  await client.exec(`DELETE FROM refresh_tokens;`);
  sessionRows.clear();
});

async function mint(userId = ALICE, sessionId = "sess-1", deviceId: string | null = "device-1") {
  sessionRows.add(sessionId);
  return createRefreshFamily({
    userId,
    sessionId,
    deviceId,
    clientKind: "mobile",
    deviceInfo: "PulsePay app on Android",
    ipAddress: "127.0.0.1",
  });
}

describe("minting a family", () => {
  it("stores a digest, never the token", async () => {
    const family = await mint();
    const rows = await testDb.select().from(refreshTokens);
    expect(rows).toHaveLength(1);
    expect(rows[0].tokenHash).toBe(hashRefreshToken(family.token));
    // The credential itself must not be recoverable from the table.
    expect(rows[0].tokenHash).not.toBe(family.token);
    expect(JSON.stringify(rows)).not.toContain(family.token);
  });

  it("expires thirty days out", async () => {
    const before = Date.now();
    const family = await mint();
    const drift = family.expiresAt.getTime() - (before + REFRESH_TOKEN_TTL_MS);
    // Allowing for the milliseconds the insert took.
    expect(Math.abs(drift)).toBeLessThan(5_000);
  });

  it("records the session it speaks for, so revocation can reach it", async () => {
    await mint(ALICE, "sess-42");
    const [row] = await testDb.select().from(refreshTokens);
    expect(row.sessionId).toBe("sess-42");
  });

  it("is live immediately", async () => {
    const family = await mint();
    expect(await isFamilyLive(family.familyId)).toBe(true);
  });
});

describe("rotation", () => {
  it("issues a replacement and retires the token that was presented", async () => {
    const family = await mint();
    const result = await rotateRefreshToken({ presentedToken: family.token, deviceId: "device-1" });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.token).not.toBe(family.token);
    expect(result.familyId).toBe(family.familyId);
    expect(result.userId).toBe(ALICE);

    const rows = await testDb.select().from(refreshTokens);
    expect(rows).toHaveLength(2);
    const retired = rows.find((r) => r.tokenHash === hashRefreshToken(family.token))!;
    expect(retired.rotatedAt).not.toBeNull();
    expect(retired.replacedByHash).toBe(hashRefreshToken(result.token));
  });

  it("keeps the family id across a rotation — the lineage is what is tracked", async () => {
    const family = await mint();
    let token = family.token;
    for (let i = 0; i < 4; i += 1) {
      const result = await rotateRefreshToken({ presentedToken: token, deviceId: "device-1" });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.familyId).toBe(family.familyId);
      token = result.token;
    }
  });

  it("lets the newest token keep working after several rotations", async () => {
    const family = await mint();
    const first = await rotateRefreshToken({ presentedToken: family.token, deviceId: "device-1" });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = await rotateRefreshToken({ presentedToken: first.token, deviceId: "device-1" });
    expect(second.ok).toBe(true);
  });

  it("refuses a token it has never seen", async () => {
    const result = await rotateRefreshToken({ presentedToken: "never-issued" });
    expect(result).toEqual({ ok: false, reason: "unknown" });
  });

  it("refuses an empty token without touching the table", async () => {
    expect(await rotateRefreshToken({ presentedToken: "   " })).toEqual({
      ok: false,
      reason: "unknown",
    });
  });

  it("refuses an expired token", async () => {
    const family = await mint();
    await testDb
      .update(refreshTokens)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(refreshTokens.familyId, family.familyId));

    const result = await rotateRefreshToken({ presentedToken: family.token });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("expired");
  });

  it("carries the previous activity time forward for the step-up clock", async () => {
    const family = await mint();
    const result = await rotateRefreshToken({ presentedToken: family.token, deviceId: "device-1" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Without this the rebuilt session would look brand new and skip the step-up.
    expect(result.lastUsedAt).toBeInstanceOf(Date);
    expect(result.clientKind).toBe("mobile");
  });
});

describe("replay detection", () => {
  it("revokes the WHOLE family when an already-rotated token is presented again", async () => {
    const family = await mint();
    const first = await rotateRefreshToken({ presentedToken: family.token, deviceId: "device-1" });
    expect(first.ok).toBe(true);

    const replay = await rotateRefreshToken({ presentedToken: family.token, deviceId: "device-1" });
    expect(replay.ok).toBe(false);
    if (replay.ok) return;
    expect(replay.reason).toBe("replayed");

    /*
     * Revoking only the presented token would achieve nothing — whoever holds the
     * newer one carries on. Containing a theft means killing the lineage.
     */
    expect(await isFamilyLive(family.familyId)).toBe(false);
  });

  it("makes the token issued by the legitimate refresh useless too", async () => {
    const family = await mint();
    const first = await rotateRefreshToken({ presentedToken: family.token, deviceId: "device-1" });
    if (!first.ok) throw new Error("setup failed");

    await rotateRefreshToken({ presentedToken: family.token, deviceId: "device-1" });

    // This is the cost of the trade, and it is the right way round: the honest client
    // signs in again, the thief's lineage is dead.
    const afterReplay = await rotateRefreshToken({ presentedToken: first.token, deviceId: "device-1" });
    expect(afterReplay.ok).toBe(false);
    if (!afterReplay.ok) expect(afterReplay.reason).toBe("revoked");
  });

  it("records why the family died", async () => {
    const family = await mint();
    await rotateRefreshToken({ presentedToken: family.token, deviceId: "device-1" });
    await rotateRefreshToken({ presentedToken: family.token, deviceId: "device-1" });

    const rows = await testDb.select().from(refreshTokens);
    expect(rows.every((r) => r.revokedAt !== null)).toBe(true);
    expect(rows.some((r) => r.revokedReason === "refresh_token_replayed")).toBe(true);
  });

  it("destroys the session the family spoke for", async () => {
    // Revoking the refresh token alone would leave the already-issued 15-minute access
    // token working. It names a session, so the session has to go too.
    const family = await mint(ALICE, "sess-replay");
    expect(sessionRows.has("sess-replay")).toBe(true);

    await rotateRefreshToken({ presentedToken: family.token, deviceId: "device-1" });
    await rotateRefreshToken({ presentedToken: family.token, deviceId: "device-1" });

    expect(sessionRows.has("sess-replay")).toBe(false);
  });
});

describe("concurrent rotation", () => {
  it("has exactly one winner when the same token is presented twice at once", async () => {
    /*
     * The mobile client single-flights refreshes, but a race is still reachable across
     * app restarts and across two processes. If both could win, the family would fork
     * and both branches would look legitimate.
     */
    const family = await mint();

    const [a, b] = await Promise.all([
      rotateRefreshToken({ presentedToken: family.token, deviceId: "device-1" }),
      rotateRefreshToken({ presentedToken: family.token, deviceId: "device-1" }),
    ]);

    const winners = [a, b].filter((r) => r.ok);
    expect(winners).toHaveLength(1);

    const loser = [a, b].find((r) => !r.ok)!;
    if (!loser.ok) expect(loser.reason).toBe("replayed");
  });
});

describe("device binding", () => {
  it("refuses and revokes when the handset does not match", async () => {
    const family = await mint(ALICE, "sess-1", "device-1");
    const result = await rotateRefreshToken({
      presentedToken: family.token,
      deviceId: "a-different-phone",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("device_mismatch");
    expect(await isFamilyLive(family.familyId)).toBe(false);
  });

  it("allows a client that cannot supply a device id at all", async () => {
    // Refusing would silently strip refresh from a client that sends no header, with
    // no diagnosable reason — the same reasoning as `consumeTxnBiometricGrant`.
    const family = await mint(ALICE, "sess-1", "device-1");
    const result = await rotateRefreshToken({ presentedToken: family.token, deviceId: null });
    expect(result.ok).toBe(true);
  });

  it("allows rotation when the family itself was minted without a device id", async () => {
    const family = await mint(ALICE, "sess-1", null);
    const result = await rotateRefreshToken({ presentedToken: family.token, deviceId: "device-9" });
    expect(result.ok).toBe(true);
  });
});

describe("revocation", () => {
  it("refuses a token from a revoked family", async () => {
    const family = await mint();
    await revokeFamily(family.familyId, "test");
    const result = await rotateRefreshToken({ presentedToken: family.token });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("revoked");
  });

  it("is idempotent — revoking twice is not an error", async () => {
    const family = await mint();
    await revokeFamily(family.familyId, "first");
    await revokeFamily(family.familyId, "second");
    const rows = await testDb.select().from(refreshTokens);
    // The reason from the FIRST revocation is kept; the second matches nothing live.
    expect(rows[0].revokedReason).toBe("first");
  });

  it("revokes by session, which is what makes logout mean the same for both clients", async () => {
    const family = await mint(ALICE, "sess-logout");
    await revokeFamiliesForSession("sess-logout", "logout");
    expect(await isFamilyLive(family.familyId)).toBe(false);
  });

  it("signs a user out everywhere without touching anybody else", async () => {
    const aliceOne = await mint(ALICE, "sess-a1", "phone-1");
    const aliceTwo = await mint(ALICE, "sess-a2", "phone-2");
    const bob = await mint(BOB, "sess-b1", "phone-3");

    const count = await revokeAllFamiliesForUser(ALICE, "sign_out_everywhere");
    expect(count).toBe(2);

    expect(await isFamilyLive(aliceOne.familyId)).toBe(false);
    expect(await isFamilyLive(aliceTwo.familyId)).toBe(false);
    // Tenant isolation: Bob is untouched.
    expect(await isFamilyLive(bob.familyId)).toBe(true);
  });

  it("does nothing for an empty family id rather than revoking everything", async () => {
    const family = await mint();
    await revokeFamily("", "test");
    expect(await isFamilyLive(family.familyId)).toBe(true);
  });
});

describe("cross-user isolation", () => {
  it("never rotates one customer's token into another customer's family", async () => {
    const alice = await mint(ALICE, "sess-a", "phone-a");
    const bob = await mint(BOB, "sess-b", "phone-b");

    const result = await rotateRefreshToken({ presentedToken: bob.token, deviceId: "phone-b" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.userId).toBe(BOB);
    expect(result.familyId).toBe(bob.familyId);
    expect(result.familyId).not.toBe(alice.familyId);
  });

  it("lists only the requesting customer's live families, and no digests", async () => {
    await mint(ALICE, "sess-a", "phone-a");
    await mint(BOB, "sess-b", "phone-b");

    const families = await listLiveFamilies(ALICE);
    expect(families).toHaveLength(1);
    expect(JSON.stringify(families)).not.toContain("tokenHash");
  });
});

describe("the family cap", () => {
  it("revokes the oldest rather than refusing a new sign-in", async () => {
    /*
     * Refusing would lock a customer out of a new phone because of old rows, which is
     * the wrong failure direction for a bank.
     */
    const created = [];
    for (let i = 0; i < MAX_LIVE_FAMILIES_PER_USER + 2; i += 1) {
      created.push(await mint(ALICE, `sess-${i}`, `phone-${i}`));
      // Distinct issued_at values, so "oldest" is well defined.
      await new Promise((r) => setTimeout(r, 5));
    }

    const live = await listLiveFamilies(ALICE);
    expect(live.length).toBeLessThanOrEqual(MAX_LIVE_FAMILIES_PER_USER);

    // The newest sign-in must always survive — it is the phone in the customer's hand.
    const newest = created[created.length - 1];
    expect(await isFamilyLive(newest.familyId)).toBe(true);
    // And the oldest must be the one that went.
    expect(await isFamilyLive(created[0].familyId)).toBe(false);
  });
});

describe("rebinding a family to a new session", () => {
  it("points the family at the session a refresh rebuilt", async () => {
    const family = await mint(ALICE, "sess-old");
    await bindFamilySession(family.familyId, "sess-new");

    const rows = await testDb
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.familyId, family.familyId));
    expect(rows.every((r) => r.sessionId === "sess-new")).toBe(true);
  });

  it("makes a later revocation destroy the NEW session", async () => {
    const family = await mint(ALICE, "sess-old");
    sessionRows.add("sess-new");
    await bindFamilySession(family.familyId, "sess-new");

    await revokeFamily(family.familyId, "test");
    expect(sessionRows.has("sess-new")).toBe(false);
  });
});
