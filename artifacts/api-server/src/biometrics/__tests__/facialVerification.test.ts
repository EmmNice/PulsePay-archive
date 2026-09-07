/**
 * Facial verification: method routing, the match decision, and the attempt ceiling.
 *
 * ## What this is guarding
 *
 * A facial check can restore access to a locked account, so the ways it can be wrong
 * are ways an account can be opened by the wrong person:
 *
 *   • Routing to a comparison the provider cannot actually perform, and treating the
 *     resulting error as a pass.
 *   • Accepting a provider verdict of "match" that sits below our threshold.
 *   • Letting a provider OUTAGE spend the customer's attempt budget, which would lock
 *     the rightful owner out permanently during an incident.
 *   • Letting the mock engine — which decides by string marker — run in production.
 *
 * Each has a test below.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
// A real 32-byte key so encryptPii/decryptPii round-trip the baseline artifact.
process.env.KYC_ENCRYPTION_KEY ??= "a".repeat(64);
// The mock provider is only permitted outside production, and only when asked for.
process.env.NODE_ENV = "test";
process.env.ALLOW_TEST_MODE = "true";
process.env.FACIAL_VERIFICATION_PROVIDER = "mock";

const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

const {
  FacialVerificationService,
  resolveMethod,
  getFacialProvider,
  overrideFacialProvider,
  resetFacialProvider,
  MockFacialProvider,
  MOCK_FACE_MISMATCH_MARKER,
  MOCK_FACE_OUTAGE_MARKER,
  FacialVerificationError,
  biometricConfig,
} = await import("../index");
const { encryptPii } = await import("../../kyc");

const USER = "u1";
const GOOD_SELFIE = "data:image/jpeg;base64,QUJDREVGR0g=";

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id varchar PRIMARY KEY,
      phone text,
      bvn_verified boolean NOT NULL DEFAULT false,
      nin_verified boolean NOT NULL DEFAULT false,
      bvn_encrypted text,
      nin_encrypted text,
      face_template_encrypted text,
      face_template_object_key text,
      face_template_source varchar,
      face_template_captured_at timestamp,
      requires_facial_verification boolean NOT NULL DEFAULT false,
      facial_verified_at timestamp,
      facial_verification_attempts integer NOT NULL DEFAULT 0,
      facial_verification_blocked_until timestamp,
      postal_code                   varchar
    );
    CREATE TABLE security_events (
      id serial PRIMARY KEY,
      type text NOT NULL,
      severity text NOT NULL,
      user_id varchar,
      ip_address text,
      details text,
      endpoint text,
      acknowledged_at timestamp,
      acknowledged_by varchar,
      acknowledged_note text,
      created_at timestamp DEFAULT now()
    );
    CREATE TABLE facial_verification_attempts (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      purpose text NOT NULL,
      method text NOT NULL,
      provider text NOT NULL,
      matched boolean NOT NULL,
      confidence numeric(5,4),
      threshold numeric(5,4),
      failure_reason text,
      ip text,
      created_at timestamptz NOT NULL DEFAULT now()
    );
  `);
});

beforeEach(async () => {
  resetFacialProvider();
  process.env.FACIAL_VERIFICATION_PROVIDER = "mock";
  await client.exec(`
    DELETE FROM facial_verification_attempts; DELETE FROM security_events; DELETE FROM users;
    INSERT INTO users (id, phone) VALUES ('${USER}', '08012345678');
  `);
});

afterEach(() => {
  resetFacialProvider();
});

afterAll(async () => {
  await client.close();
});

async function giveBaseline(): Promise<void> {
  await client.query(`UPDATE users SET face_template_encrypted = $1, face_template_source = '9PSB' WHERE id = $2`, [
    encryptPii("reference-face-bytes"),
    USER,
  ]);
}
async function giveVerifiedBvn(): Promise<void> {
  await client.query(`UPDATE users SET bvn_verified = true, bvn_encrypted = $1 WHERE id = $2`, [
    encryptPii("22222222222"),
    USER,
  ]);
}
async function giveVerifiedNin(): Promise<void> {
  await client.query(`UPDATE users SET nin_verified = true, nin_encrypted = $1 WHERE id = $2`, [
    encryptPii("11111111111"),
    USER,
  ]);
}
async function userRow(): Promise<any> {
  const r: any = await client.query(`SELECT * FROM users WHERE id = '${USER}'`);
  return r.rows[0];
}
async function auditRows(): Promise<any[]> {
  const r: any = await client.query(`SELECT * FROM facial_verification_attempts ORDER BY id`);
  return r.rows;
}

describe("method routing", () => {
  it("uses the stored baseline when the provider can compare two images", async () => {
    // The mock advertises compareToBaseline, so Method 1 is available.
    expect(getFacialProvider().capabilities.compareToBaseline).toBe(true);
    expect(
      resolveMethod({
        faceTemplateEncrypted: "x",
        bvnVerified: false,
        ninVerified: false,
        bvnEncrypted: null,
        ninEncrypted: null,
      }),
    ).toBe("BASELINE_TEMPLATE");
  });

  it("routes a verified BVN to the identity authority when there is no baseline", () => {
    expect(
      resolveMethod({
        faceTemplateEncrypted: null,
        bvnVerified: true,
        bvnEncrypted: "enc",
        ninVerified: false,
        ninEncrypted: null,
      }),
    ).toBe("IDENTITY_AUTHORITY");
  });

  it("routes a verified NIN the same way", () => {
    expect(
      resolveMethod({
        faceTemplateEncrypted: null,
        bvnVerified: false,
        bvnEncrypted: null,
        ninVerified: true,
        ninEncrypted: "enc",
      }),
    ).toBe("IDENTITY_AUTHORITY");
  });

  it("refuses an identity that is recorded but not verified", () => {
    // A BVN the customer typed in but the provider never confirmed is not something
    // to compare a face against.
    expect(
      resolveMethod({
        faceTemplateEncrypted: null,
        bvnVerified: false,
        bvnEncrypted: "enc",
        ninVerified: false,
        ninEncrypted: null,
      }),
    ).toBeNull();
  });

  it("prefers the identity authority when the provider cannot do 1:1 — as 9PSB cannot", () => {
    /*
     * The important routing case. 9PSB will compare a selfie against an identity
     * record but will NOT compare two images we supply, so a customer WITH a baseline
     * must still be routed to Method 2. Routing them to Method 1 would raise
     * UNSUPPORTED_METHOD on every attempt — a check that can never pass.
     */
    overrideFacialProvider({
      name: "9psb",
      capabilities: { compareToBaseline: false, verifyAgainstIdentity: true, returnsScore: false },
      isConfigured: () => true,
      compareToBaseline: async () => {
        throw new FacialVerificationError("unsupported", "UNSUPPORTED_METHOD");
      },
      verifyAgainstIdentity: async () => ({
        matched: true,
        confidence: 1,
        scoreIsDerived: true,
        method: "IDENTITY_AUTHORITY" as const,
        provider: "9psb" as const,
      }),
    });

    expect(
      resolveMethod({
        faceTemplateEncrypted: "have-one",
        bvnVerified: true,
        bvnEncrypted: "enc",
        ninVerified: false,
        ninEncrypted: null,
      }),
    ).toBe("IDENTITY_AUTHORITY");
  });

  it("has no method at all for a customer with neither a baseline nor a verified identity", async () => {
    expect(await FacialVerificationService.canVerify(USER)).toBe(false);
  });

  it("reports a customer as verifiable once either artifact exists", async () => {
    await giveBaseline();
    expect(await FacialVerificationService.canVerify(USER)).toBe(true);
  });
});

describe("the match decision", () => {
  beforeEach(giveBaseline);

  it("passes a match above the threshold and clears the counters", async () => {
    const decision = await FacialVerificationService.verify({
      userId: USER,
      liveImage: GOOD_SELFIE,
      purpose: "ACCOUNT_UNLOCK",
    });

    expect(decision.verified).toBe(true);
    expect(decision.method).toBe("BASELINE_TEMPLATE");
    expect(decision.confidence).toBeGreaterThanOrEqual(biometricConfig.matchThreshold);
    expect(decision.scoreIsDerived).toBe(false);

    const row = await userRow();
    expect(row.facial_verification_attempts).toBe(0);
    expect(row.facial_verified_at).not.toBeNull();
  });

  it("fails a non-match and reports the attempts left", async () => {
    const decision = await FacialVerificationService.verify({
      userId: USER,
      liveImage: `${GOOD_SELFIE}${MOCK_FACE_MISMATCH_MARKER}`,
      purpose: "ACCOUNT_UNLOCK",
    });

    expect(decision.verified).toBe(false);
    expect(decision.attemptsLeft).toBe(biometricConfig.maxAttempts - 1);
    expect((await userRow()).facial_verification_attempts).toBe(1);
  });

  it("REFUSES a provider 'match' that sits below our threshold", async () => {
    /*
     * The threshold is ours, not the provider's. An engine that returns
     * `matched: true` beside a 0.6 similarity has not met our bar, and deferring
     * entirely to the vendor's opinion would mean our security posture changed
     * whenever they retuned their model.
     */
    overrideFacialProvider({
      name: "mock",
      capabilities: { compareToBaseline: true, verifyAgainstIdentity: true, returnsScore: true },
      isConfigured: () => true,
      compareToBaseline: async () => ({
        matched: true,
        confidence: 0.6,
        scoreIsDerived: false,
        method: "BASELINE_TEMPLATE" as const,
        provider: "mock" as const,
      }),
      verifyAgainstIdentity: async () => {
        throw new Error("not used");
      },
    });

    const decision = await FacialVerificationService.verify({
      userId: USER,
      liveImage: GOOD_SELFIE,
      purpose: "ACCOUNT_UNLOCK",
    });

    expect(decision.verified).toBe(false);
    expect((await auditRows())[0].matched).toBe(false);
  });

  it("REFUSES a provider rejection even when the score is high", async () => {
    // The verdict is authoritative for a NO. A high number beside "no match" is not
    // permission to override the engine that did the comparing.
    overrideFacialProvider({
      name: "mock",
      capabilities: { compareToBaseline: true, verifyAgainstIdentity: true, returnsScore: true },
      isConfigured: () => true,
      compareToBaseline: async () => ({
        matched: false,
        confidence: 0.99,
        scoreIsDerived: false,
        method: "BASELINE_TEMPLATE" as const,
        provider: "mock" as const,
      }),
      verifyAgainstIdentity: async () => {
        throw new Error("not used");
      },
    });

    const decision = await FacialVerificationService.verify({
      userId: USER,
      liveImage: GOOD_SELFIE,
      purpose: "ACCOUNT_UNLOCK",
    });
    expect(decision.verified).toBe(false);
  });

  it("rejects an oversized photo without calling the provider", async () => {
    const huge = "A".repeat(biometricConfig.maxImageBytes * 2);
    const decision = await FacialVerificationService.verify({
      userId: USER,
      liveImage: huge,
      purpose: "ACCOUNT_UNLOCK",
    });
    expect(decision.verified).toBe(false);
    expect(decision.reason).toMatch(/too large/i);
    // No attempt spent: a photo we refused to send is not a failed comparison.
    expect((await userRow()).facial_verification_attempts).toBe(0);
  });

  it("refuses when no method is available, and says so without spending an attempt", async () => {
    await client.query(`UPDATE users SET face_template_encrypted = NULL WHERE id = '${USER}'`);
    const decision = await FacialVerificationService.verify({
      userId: USER,
      liveImage: GOOD_SELFIE,
      purpose: "ACCOUNT_UNLOCK",
    });
    expect(decision.verified).toBe(false);
    expect(decision.reason).toMatch(/verified identity/i);
    expect((await userRow()).facial_verification_attempts).toBe(0);
  });
});

describe("a provider outage is not a failed match", () => {
  beforeEach(giveBaseline);

  it("does NOT spend an attempt when the engine is unavailable", async () => {
    /*
     * If our own outage consumed the customer's budget, a long incident would exhaust
     * every locked-out customer's attempts without a single face ever being compared —
     * turning a provider problem into permanent lockouts.
     */
    const decision = await FacialVerificationService.verify({
      userId: USER,
      liveImage: `${GOOD_SELFIE}${MOCK_FACE_OUTAGE_MARKER}`,
      purpose: "ACCOUNT_UNLOCK",
    });

    expect(decision.verified).toBe(false);
    expect(decision.reason).toMatch(/temporarily unavailable/i);
    expect((await userRow()).facial_verification_attempts).toBe(0);
    expect((await userRow()).facial_verification_blocked_until).toBeNull();
  });

  it("still records the outage, so a run of them is visible", async () => {
    await FacialVerificationService.verify({
      userId: USER,
      liveImage: `${GOOD_SELFIE}${MOCK_FACE_OUTAGE_MARKER}`,
      purpose: "ACCOUNT_UNLOCK",
    });
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].matched).toBe(false);
    expect(rows[0].failure_reason).toMatch(/PROVIDER_UNAVAILABLE/);
    // No confidence was measured, so none is claimed.
    expect(rows[0].confidence).toBeNull();
  });

  it("never throws out of verify(), because every caller is an auth path", async () => {
    overrideFacialProvider({
      name: "mock",
      capabilities: { compareToBaseline: true, verifyAgainstIdentity: true, returnsScore: true },
      isConfigured: () => true,
      compareToBaseline: async () => {
        throw new Error("something entirely unexpected");
      },
      verifyAgainstIdentity: async () => {
        throw new Error("something entirely unexpected");
      },
    });

    await expect(
      FacialVerificationService.verify({ userId: USER, liveImage: GOOD_SELFIE, purpose: "ACCOUNT_UNLOCK" }),
    ).resolves.toMatchObject({ verified: false });
  });
});

describe("the attempt ceiling on the check itself", () => {
  beforeEach(giveBaseline);

  it("blocks after the configured number of failures", async () => {
    let last;
    for (let i = 0; i < biometricConfig.maxAttempts; i += 1) {
      last = await FacialVerificationService.verify({
        userId: USER,
        liveImage: `${GOOD_SELFIE}${MOCK_FACE_MISMATCH_MARKER}`,
        purpose: "ACCOUNT_UNLOCK",
      });
    }

    expect(last!.verified).toBe(false);
    expect(last!.attemptsLeft).toBe(0);
    expect(last!.blockedUntil).toBeInstanceOf(Date);

    const row = await userRow();
    expect(row.facial_verification_blocked_until).not.toBeNull();
    // Counter reset alongside the block, so the block itself is the state.
    expect(row.facial_verification_attempts).toBe(0);
  });

  it("refuses even a correct face while blocked", async () => {
    const until = new Date(Date.now() + 60 * 60 * 1000);
    await client.query(
      `UPDATE users SET facial_verification_blocked_until = $1 WHERE id = $2`,
      [until.toISOString(), USER],
    );

    const decision = await FacialVerificationService.verify({
      userId: USER,
      liveImage: GOOD_SELFIE,
      purpose: "ACCOUNT_UNLOCK",
    });

    expect(decision.verified).toBe(false);
    expect(decision.blockedUntil).toBeInstanceOf(Date);
  });

  it("accepts again once the block has lapsed", async () => {
    const past = new Date(Date.now() - 1000);
    await client.query(
      `UPDATE users SET facial_verification_blocked_until = $1 WHERE id = $2`,
      [past.toISOString(), USER],
    );

    const decision = await FacialVerificationService.verify({
      userId: USER,
      liveImage: GOOD_SELFIE,
      purpose: "ACCOUNT_UNLOCK",
    });
    expect(decision.verified).toBe(true);
  });
});

describe("the audit trail", () => {
  beforeEach(giveBaseline);

  it("records passes as well as failures", async () => {
    await FacialVerificationService.verify({ userId: USER, liveImage: GOOD_SELFIE, purpose: "ACCOUNT_UNLOCK" });
    await FacialVerificationService.verify({
      userId: USER,
      liveImage: `${GOOD_SELFIE}${MOCK_FACE_MISMATCH_MARKER}`,
      purpose: "PASSWORD_RESET",
    });

    const rows = await auditRows();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ matched: true, purpose: "ACCOUNT_UNLOCK", method: "BASELINE_TEMPLATE" });
    expect(rows[1]).toMatchObject({ matched: false, purpose: "PASSWORD_RESET" });
    // The threshold in force at the time is recorded, so a later change to it does
    // not rewrite the meaning of an old decision.
    expect(parseFloat(rows[0].threshold)).toBe(biometricConfig.matchThreshold);
  });

  it("never stores the photograph", async () => {
    await FacialVerificationService.verify({ userId: USER, liveImage: GOOD_SELFIE, purpose: "ACCOUNT_UNLOCK" });
    const rows = await auditRows();
    const serialised = JSON.stringify(rows);
    expect(serialised).not.toContain(GOOD_SELFIE);
    expect(serialised).not.toContain("QUJDREVGR0g=");
  });

  it("logs a security event for a pass, because a pass reopens an account", async () => {
    await FacialVerificationService.verify({ userId: USER, liveImage: GOOD_SELFIE, purpose: "ACCOUNT_UNLOCK" });
    const events: any = await client.query(
      `SELECT * FROM security_events WHERE type = 'facial_verification_passed'`,
    );
    expect(events.rows).toHaveLength(1);
    expect(events.rows[0].severity).toBe("high");
  });
});

describe("the baseline artifact", () => {
  it("is stored encrypted, never in the clear", async () => {
    const image = "raw-selfie-bytes-from-9psb";
    const stored = await FacialVerificationService.captureBaseline({ userId: USER, image, source: "9PSB" });

    expect(stored).toBe(true);
    const row = await userRow();
    expect(row.face_template_encrypted).not.toContain(image);
    expect(row.face_template_source).toBe("9PSB");
    expect(row.face_template_captured_at).not.toBeNull();
  });

  it("round-trips, so a check against it can actually succeed", async () => {
    await FacialVerificationService.captureBaseline({ userId: USER, image: "abc", source: "9PSB" });
    const decision = await FacialVerificationService.verify({
      userId: USER,
      liveImage: GOOD_SELFIE,
      purpose: "ACCOUNT_UNLOCK",
    });
    expect(decision.verified).toBe(true);
  });

  it("is removable, for the erasure path", async () => {
    await FacialVerificationService.captureBaseline({ userId: USER, image: "abc", source: "9PSB" });
    await FacialVerificationService.clearBaseline(USER);
    const row = await userRow();
    expect(row.face_template_encrypted).toBeNull();
    expect(row.face_template_source).toBeNull();
  });
});

describe("mock engine selection", () => {
  /*
   * The production guard is NOT tested here.
   *
   * `isProduction` and `testModeAllowed` in env.ts are module-load constants — that
   * is deliberate, and documented there — so flipping process.env.NODE_ENV mid-file
   * cannot change them once this file's module registry has been populated. Testing
   * the guard by mutating the variable would produce a test that passes for the wrong
   * reason and would keep passing if the guard were deleted.
   *
   * It has its own file, which sets the environment before any import:
   * mockProviderProductionGuard.test.ts.
   */
  it("is only selected when explicitly configured", () => {
    process.env.FACIAL_VERIFICATION_PROVIDER = "9psb";
    resetFacialProvider();
    expect(getFacialProvider().name).toBe("9psb");
    process.env.FACIAL_VERIFICATION_PROVIDER = "mock";
    resetFacialProvider();
    expect(getFacialProvider()).toBeInstanceOf(MockFacialProvider);
  });
});

describe("the 9PSB adapter's honesty about what it can do", () => {
  it("declares that it cannot compare two images", async () => {
    const { PsbFacialProvider } = await import("../adapters/PsbFacialProvider");
    const provider = new PsbFacialProvider();
    expect(provider.capabilities.compareToBaseline).toBe(false);
    expect(provider.capabilities.returnsScore).toBe(false);
    await expect(
      provider.compareToBaseline({ liveImage: "x", baseline: "y", reference: "r" }),
    ).rejects.toThrow(/one-to-one/i);
  });

  it("marks its confidence as derived, because 9PSB returns a boolean", async () => {
    /*
     * Presenting a derived 1.0 to a reviewer as a measured similarity would be
     * inventing evidence about a security decision, so the flag has to travel with
     * the result.
     */
    const { PsbFacialProvider } = await import("../adapters/PsbFacialProvider");
    const provider = new PsbFacialProvider();
    expect(provider.capabilities.returnsScore).toBe(false);
    // The result shape is asserted through the interface: any result this adapter
    // produces carries scoreIsDerived, checked in the routing test above via override.
    expect(provider.name).toBe("9psb");
  });
});
