import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  environmentFromKey,
  issueApiKey,
  looksLikeApiKey,
  parseBearerToken,
  revokeApiKey,
  touchApiKey,
  verifyApiKey,
} from "./apiKeys.js";
import { type TestDatabase, createTestDatabase, seedBusiness } from "../__tests__/support/database.js";

const PEPPER = "a-sufficiently-long-test-pepper";

/**
 * A 32-character token from the key alphabet: correct shape, never issued.
 *
 * Named rather than inlined because getting the length wrong by two characters
 * silently turns an "unknown key" assertion into a "malformed" one, which tests
 * the wrong branch while still failing for a confusing reason. It did exactly
 * that on the first run.
 */
const VALID_SHAPE_TOKEN = "ABCDEFGHJKMNPQRSTVWXYZ0123456789";
const UNKNOWN_TEST_KEY = `pp_sk_test_${VALID_SHAPE_TOKEN}`;
const UNKNOWN_LIVE_KEY = `pp_sk_live_${VALID_SHAPE_TOKEN}`;

let database: TestDatabase;
let alice: number;
let bob: number;

beforeAll(async () => {
  database = await createTestDatabase();
  alice = await seedBusiness(database, { legalName: "Alice Retail Ltd" });
  bob = await seedBusiness(database, { legalName: "Bob Logistics Ltd" });
}, 60_000);

afterAll(async () => {
  await database?.close();
});

const issue = (businessId: number, environment: "sandbox" | "production" = "sandbox") =>
  issueApiKey(database.collect, {
    businessId,
    environment,
    keyType: "secret",
    scopes: ["payments:read", "payments:write"],
    label: "test key",
    pepper: PEPPER,
  });

const verify = (secret: string, deploymentEnvironment: "sandbox" | "production" = "sandbox") =>
  verifyApiKey(database.collect, { secret, deploymentEnvironment, pepper: PEPPER });

describe("header parsing", () => {
  it("extracts a bearer token", () => {
    expect(parseBearerToken("Bearer pp_sk_test_abc")).toBe("pp_sk_test_abc");
    expect(parseBearerToken("bearer pp_sk_test_abc")).toBe("pp_sk_test_abc");
    expect(parseBearerToken("  Bearer   pp_sk_test_abc  ")).toBe("pp_sk_test_abc");
  });

  it("returns null for ordinary malformed traffic rather than throwing", () => {
    // An unauthenticated endpoint sees a steady trickle of this. It is not an
    // exceptional condition.
    for (const header of [undefined, null, "", "Basic abc", "Bearer", "Bearer a b", "pp_sk_test_x"]) {
      expect(parseBearerToken(header), String(header)).toBeNull();
    }
  });
});

describe("shape checking before any database work", () => {
  it("recognises a well-formed key", async () => {
    const issued = await issue(alice);
    expect(looksLikeApiKey(issued.secret)).toBe(true);
  });

  it("rejects rubbish without a lookup", async () => {
    for (const candidate of [
      "null",
      "undefined",
      "pp_sk_test_short",
      "pp_xx_test_ABCDEFGHJKMNPQRSTVWXYZ23456789",
      "sk_test_ABCDEFGHJKMNPQRSTVWXYZ23456789AB",
      "pp_sk_staging_ABCDEFGHJKMNPQRSTVWXYZ23456789AB",
      "",
    ]) {
      expect(looksLikeApiKey(candidate), candidate).toBe(false);
      const result = await verify(candidate);
      expect(result.ok, candidate).toBe(false);
      if (!result.ok) expect(["malformed", "missing"]).toContain(result.reason);
    }
  });

  it("reads the environment from the plaintext prefix", () => {
    expect(VALID_SHAPE_TOKEN).toHaveLength(32);
    expect(environmentFromKey(UNKNOWN_TEST_KEY)).toBe("sandbox");
    expect(environmentFromKey(UNKNOWN_LIVE_KEY)).toBe("production");
    expect(environmentFromKey("nonsense")).toBeNull();
  });
});

describe("issuance", () => {
  it("returns the secret exactly once and stores only its hash", async () => {
    const issued = await issue(alice);
    const stored = await database.query<{ secret_hash: string; last4: string }>(
      `SELECT secret_hash, last4 FROM collect.api_keys WHERE id = $1`,
      [issued.apiKeyId],
    );
    // The plaintext must appear nowhere in the row.
    expect(stored[0]!.secret_hash).not.toContain(issued.secret);
    expect(stored[0]!.secret_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(stored[0]!.last4).toBe(issued.secret.slice(-4));
  });

  it("generates a public id that does not embed the secret", async () => {
    // public_id is designed to be safe to log and to quote in a support ticket.
    // Deriving it from the secret would publish part of the credential everywhere
    // the id goes.
    const issued = await issue(alice);
    expect(issued.publicId).toMatch(/^key_/);
    const tail = issued.secret.slice(-24);
    expect(issued.publicId).not.toContain(tail);
    expect(issued.secret).not.toContain(issued.publicId.replace("key_", ""));
  });

  it("refuses a scope outside the API-key set", async () => {
    // team:write and friends require a signed-in human with a second factor. A
    // leaked server credential must not be able to add a colleague.
    await expect(
      issueApiKey(database.collect, {
        businessId: alice,
        environment: "sandbox",
        keyType: "secret",
        // Cast because the whole point is that this value must be rejected at
        // runtime even when it slips past the type.
        scopes: ["team:write" as "payments:read"],
        pepper: PEPPER,
      }),
    ).rejects.toThrow(/not a valid API key scope/);
  });

  it("never produces the same secret twice", async () => {
    const secrets = new Set<string>();
    for (let i = 0; i < 20; i++) secrets.add((await issue(alice)).secret);
    expect(secrets.size).toBe(20);
  });
});

describe("verification", () => {
  it("accepts a valid key and binds the right tenant, scopes and environment", async () => {
    const issued = await issue(alice);
    const result = await verify(issued.secret);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.actor.businessId).toBe(alice);
      expect(result.actor.environment).toBe("sandbox");
      expect(result.actor.scopes).toEqual(["payments:read", "payments:write"]);
      expect(result.publicId).toBe(issued.publicId);
    }
  });

  it("does not confuse two merchants' keys", async () => {
    const aliceKey = await issue(alice);
    const bobKey = await issue(bob);
    const a = await verify(aliceKey.secret);
    const b = await verify(bobKey.secret);
    expect(a.ok && a.actor.businessId).toBe(alice);
    expect(b.ok && b.actor.businessId).toBe(bob);
  });

  it("rejects an unknown key that is nevertheless correctly shaped", async () => {
    // Distinct from the malformed case: this one reaches the database and finds
    // nothing, which is the branch worth exercising.
    const result = await verify(UNKNOWN_TEST_KEY);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("unknown");
  });

  it("rejects a key hashed with a different pepper", async () => {
    // The pepper lives in configuration, not the database, so a leaked dump alone
    // does not permit verifying guessed keys.
    const issued = await issue(alice);
    const result = await verifyApiKey(database.collect, {
      secret: issued.secret,
      deploymentEnvironment: "sandbox",
      pepper: "a-completely-different-pepper-value",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("unknown");
  });
});

describe("revocation takes effect immediately", () => {
  it("stops authenticating a revoked key", async () => {
    const issued = await issue(alice);
    expect((await verify(issued.secret)).ok).toBe(true);

    const revoked = await revokeApiKey(database.collect, {
      businessId: alice,
      environment: "sandbox",
      apiKeyId: issued.apiKeyId,
      revokedBy: "test",
      reason: "rotated",
    });
    expect(revoked).toBe(true);

    // No cache to expire: the next request is already refused.
    const result = await verify(issued.secret);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("revoked");
      // Reported distinctly from `unknown` on purpose: whoever holds a revoked
      // key already knows it existed, and "rotate your key" is far more useful
      // than an unexplained rejection.
      expect(result.message).toMatch(/revoked/i);
      expect(result.businessId).toBe(alice);
    }
  });

  it("is idempotent, so the audit trail keeps the moment access ended", async () => {
    const issued = await issue(alice);
    expect(
      await revokeApiKey(database.collect, {
        businessId: alice,
        environment: "sandbox",
        apiKeyId: issued.apiKeyId,
        revokedBy: "test",
      }),
    ).toBe(true);
    expect(
      await revokeApiKey(database.collect, {
        businessId: alice,
        environment: "sandbox",
        apiKeyId: issued.apiKeyId,
        revokedBy: "test",
      }),
    ).toBe(false);
  });

  it("cannot be revoked by another merchant", async () => {
    // Row-level security means Bob's scope cannot even see Alice's key.
    const issued = await issue(alice);
    const revoked = await revokeApiKey(database.collect, {
      businessId: bob,
      environment: "sandbox",
      apiKeyId: issued.apiKeyId,
      revokedBy: "attacker",
    });
    expect(revoked).toBe(false);
    expect((await verify(issued.secret)).ok).toBe(true);
  });
});

describe("expiry", () => {
  it("rejects a key past its expiry", async () => {
    const issued = await issueApiKey(database.collect, {
      businessId: alice,
      environment: "sandbox",
      keyType: "secret",
      scopes: ["payments:read"],
      expiresAt: new Date(Date.now() - 1000),
      pepper: PEPPER,
    });
    const result = await verify(issued.secret);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("expired");
  });

  it("accepts a key inside its rotation window", async () => {
    // Rotation issues a new key while the old one stays valid until it expires,
    // so an integration can roll over without downtime.
    const issued = await issueApiKey(database.collect, {
      businessId: alice,
      environment: "sandbox",
      keyType: "secret",
      scopes: ["payments:read"],
      expiresAt: new Date(Date.now() + 60_000),
      pepper: PEPPER,
    });
    expect((await verify(issued.secret)).ok).toBe(true);
  });
});

describe("environment gating", () => {
  it("refuses a test key on a live deployment", async () => {
    const issued = await issue(alice, "sandbox");
    const result = await verify(issued.secret, "production");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("environment_mismatch");
      // The message must say which way round the mistake is; no amount of
      // key-checking fixes an integration pointed at the wrong deployment.
      expect(result.message).toMatch(/test key/);
    }
  });

  it("refuses a live key on a test deployment", async () => {
    await database.query(
      `UPDATE collect.businesses SET onboarding_state = 'approved', live_enabled = true WHERE id = $1`,
      [alice],
    );
    const issued = await issue(alice, "production");
    const result = await verify(issued.secret, "sandbox");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("environment_mismatch");
      expect(result.message).toMatch(/live key/);
    }
  });

  it("rejects the mismatch before touching the database", async () => {
    // Read from the plaintext prefix, so the common integration mistake costs
    // nothing and answers precisely. This key does not exist, and the mismatch is
    // still detected — proving the check happens before the lookup.
    const result = await verify(UNKNOWN_LIVE_KEY, "sandbox");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toBe("environment_mismatch");
  });

  it("refuses a live key until the business is enabled for live access", async () => {
    // A production key is inert until approval, so an approval later withdrawn
    // cannot leave working credentials behind.
    await database.query(
      `UPDATE collect.businesses SET onboarding_state = 'approved', live_enabled = true WHERE id = $1`,
      [bob],
    );
    const issued = await issue(bob, "production");
    expect((await verify(issued.secret, "production")).ok).toBe(true);

    await database.query(`UPDATE collect.businesses SET live_enabled = false WHERE id = $1`, [bob]);
    const result = await verify(issued.secret, "production");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("environment_mismatch");
      expect(result.message).toMatch(/not enabled for live access/);
    }
  });
});

describe("usage tracking", () => {
  it("records last use outside the verification path", async () => {
    const issued = await issue(alice);
    await touchApiKey(database.collect, issued.apiKeyId);
    const rows = await database.query<{ last_used_at: string | null }>(
      `SELECT last_used_at FROM collect.api_keys WHERE id = $1`,
      [issued.apiKeyId],
    );
    expect(rows[0]!.last_used_at).not.toBeNull();
  });

  it("never throws, so telemetry cannot fail a payment", async () => {
    await expect(touchApiKey(database.collect, 999_999)).resolves.toBeUndefined();
  });

  it("is not performed by verification itself", async () => {
    // An UPDATE on every authenticated call would serialise on the row under load
    // and add latency for a field nothing depends on being current.
    const issued = await issue(alice);
    await verify(issued.secret);
    const rows = await database.query<{ last_used_at: string | null }>(
      `SELECT last_used_at FROM collect.api_keys WHERE id = $1`,
      [issued.apiKeyId],
    );
    expect(rows[0]!.last_used_at).toBeNull();
  });
});
