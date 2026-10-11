import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.SWERV_API_KEY ??= "test-key";
process.env.SWERV_BASE_URL ??= "https://swerv.test";

const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

vi.mock("../cards/issuer", () => ({
  cardIssuerName: () => "swerv",
  cardIssuingConfigured: () => true,
  cardIssuerFor: () => {
    throw new Error("the issuer must not be called while merely re-queueing a row");
  },
}));

vi.mock("../kyc", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  decryptPii: (value: string) => String(value).replace(/^plain:/, ""),
}));

const { reviveSkippedCardKycSync, retryCardKycNow, enqueueCardKycSync } = await import(
  "../cards/kycSync"
);
const { VERIFIED_KYC_BACKFILL_SQL } = await import("../migrate_swerv.js");

const USER = "user-xally";

async function seedUser(patch: Record<string, unknown> = {}) {
  const cols = {
    id: USER,
    email: "xally@example.com",
    first_name: "Xally",
    last_name: "Adeyemi",
    phone: "08012345678",
    kyc_tier: 2,
    bvn_verified: true,
    nin_verified: true,
    identity_status: "SIMULATED",
    date_of_birth: "1994-04-01",
    street_address: "14B Adeola Odeku Street",
    city: "Lagos",
    state: "Lagos",
    postal_code: "101241",
    kyc_id_type: "NIN",
    bvn_encrypted: "plain:22222222222",
    nin_encrypted: "plain:11111111111",
    ...patch,
  };
  const keys = Object.keys(cols);
  await client.query(
    `INSERT INTO users (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")})
     ON CONFLICT (id) DO UPDATE SET ${keys.filter((k) => k !== "id").map((k) => `${k} = excluded.${k}`).join(", ")}`,
    keys.map((k) => (cols as any)[k]),
  );
}

async function seedRow(patch: { status: string; tier?: number; lastError?: string | null; attempts?: number; operation?: string | null }) {
  await client.query(
    `INSERT INTO card_kyc_sync (user_id, provider, tier, status, attempts, operation, last_error, next_attempt_at, created_at, updated_at)
     VALUES ($1, 'swerv', $2, $3, $4, $5, $6, now(), now(), now())`,
    [USER, patch.tier ?? 2, patch.status, patch.attempts ?? 0, patch.operation ?? null, patch.lastError ?? null],
  );
}

const rowState = async (tier = 2) => {
  const r = await client.query<{ status: string; attempts: number; last_error: string | null; due: boolean }>(
    `SELECT status, attempts, last_error, next_attempt_at <= now() AS due
       FROM card_kyc_sync WHERE user_id = $1 AND tier = $2`,
    [USER, tier],
  );
  return r.rows[0];
};

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (
      id text PRIMARY KEY,
      email text,
      first_name text,
      last_name text,
      middle_name text,
      phone text,
      kyc_tier integer NOT NULL DEFAULT 0,
      bvn_verified boolean DEFAULT false,
      nin_verified boolean DEFAULT false,
      identity_status text,
      first_name_encrypted text,
      date_of_birth text,
      date_of_birth_encrypted text,
      gender text,
      place_of_birth text,
      bvn_encrypted text,
      nin_encrypted text,
      kyc_id_type text,
      kyc_id_number_encrypted text,
      street_address text,
      city text,
      state text,
      lga text,
      postal_code text
    );
    CREATE TABLE card_kyc_sync (
      id serial PRIMARY KEY,
      user_id text NOT NULL,
      provider text NOT NULL,
      tier integer NOT NULL,
      status text NOT NULL,
      attempts integer NOT NULL DEFAULT 0,
      operation text,
      last_error text,
      next_attempt_at timestamptz,
      synced_at timestamptz,
      claim_token uuid,
      lease_expires_at timestamptz,
      provider_call_started_at timestamptz,
      provider_accepted_at timestamptz,
      review_after timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (user_id, provider, tier)
    );
  `);
});

beforeEach(async () => {
  await client.exec("DELETE FROM card_kyc_sync; DELETE FROM users;");
});

describe("the reported customer", () => {
  const SIMULATED_SKIP =
    "identity_simulated: identityStatus is SIMULATED — the identity was never checked against the provider";

  it("stays skipped while the identity is still simulated", async () => {
    await seedUser({ identity_status: "SIMULATED" });
    await seedRow({ status: "skipped", lastError: SIMULATED_SKIP });

    expect(await reviveSkippedCardKycSync(USER, "test")).toBe(0);
    expect((await rowState())?.status).toBe("skipped");
  });

  it("is revived once the identity is genuinely verified", async () => {
    await seedUser({ identity_status: "VERIFIED" });
    await seedRow({ status: "skipped", lastError: SIMULATED_SKIP });

    expect(await reviveSkippedCardKycSync(USER, "test")).toBe(1);
    const row = await rowState();
    expect(row?.status).toBe("pending");
    expect(row?.due).toBe(true);
    expect(row?.last_error).toBeNull();
  });

  it("is not revived by a second enqueue, which is what made this invisible", async () => {
    await seedUser({ identity_status: "VERIFIED" });
    await seedRow({ status: "skipped", lastError: SIMULATED_SKIP });

    await enqueueCardKycSync({ userId: USER, tier: 2, reason: "test_reenqueue" });
    expect((await rowState())?.status).toBe("skipped");

    await retryCardKycNow(USER, "test");
    expect((await rowState())?.status).toBe("pending");
  });

  it("resets attempts, because the row never spent them on the provider", async () => {
    await seedUser({ identity_status: "VERIFIED" });
    await seedRow({ status: "skipped", lastError: SIMULATED_SKIP, attempts: 9 });

    await reviveSkippedCardKycSync(USER, "test");
    expect((await rowState())?.attempts).toBe(0);
  });
});

describe("what must never be revived", () => {
  it("revives a genuinely verified legacy backfill row with no stored error", async () => {
    await seedUser({ identity_status: "VERIFIED" });
    await seedRow({ status: "skipped", operation: "verified_tier_backfill", lastError: null });

    expect(await reviveSkippedCardKycSync(USER, "configuration_enabled")).toBe(1);
    expect((await rowState())?.status).toBe("pending");
  });

  it("does not revive a null-error skipped row without backfill provenance", async () => {
    await seedUser({ identity_status: "VERIFIED" });
    await seedRow({ status: "skipped", operation: "operator_hold", lastError: null });

    expect(await reviveSkippedCardKycSync(USER, "configuration_enabled")).toBe(0);
    expect((await rowState())?.status).toBe("skipped");
  });

  it("leaves an issuer-side identity collision alone", async () => {
    await seedUser({ identity_status: "VERIFIED" });
    await seedRow({
      status: "skipped",
      lastError:
        "BVN has been used by another customer — the identity on this profile is already registered to a different customer at swerv",
    });

    expect(await reviveSkippedCardKycSync(USER, "test")).toBe(0);
    expect((await rowState())?.status).toBe("skipped");
  });

  it("leaves the issuer's own document validation refusal alone", async () => {
    await seedUser({ identity_status: "VERIFIED" });
    await seedRow({
      status: "skipped",
      lastError:
        "Key: 'CustomerKycInput.Tier2.Document' Error:Field validation for 'Document' failed on the 'required' tag — swerv requires a verified identity document for this tier",
    });

    expect(await reviveSkippedCardKycSync(USER, "test")).toBe(0);
  });

  it("revives a row once the configured provider host is usable", async () => {
    await seedUser({ identity_status: "VERIFIED" });
    await seedRow({ status: "skipped", lastError: "swerv is not configured" });

    expect(await reviveSkippedCardKycSync(USER, "test")).toBe(1);
    expect((await rowState())?.status).toBe("pending");
  });

  it("does not revive configuration work across a live-to-sandbox mismatch", async () => {
    const previousEnvironment = process.env.PROVIDER_ENV;
    const previousBaseUrl = process.env.SWERV_BASE_URL;
    process.env.PROVIDER_ENV = "live";
    process.env.SWERV_BASE_URL = "https://sandbox.swervpay.co/api/v1";
    try {
      await seedUser({ identity_status: "VERIFIED" });
      await seedRow({ status: "skipped", lastError: "swerv is not configured" });
      expect(await reviveSkippedCardKycSync(USER, "test")).toBe(0);
      expect((await rowState())?.status).toBe("skipped");
    } finally {
      if (previousEnvironment === undefined) delete process.env.PROVIDER_ENV;
      else process.env.PROVIDER_ENV = previousEnvironment;
      if (previousBaseUrl === undefined) delete process.env.SWERV_BASE_URL;
      else process.env.SWERV_BASE_URL = previousBaseUrl;
    }
  });

  it("does not touch synced, pending, failed or abandoned rows", async () => {
    await seedUser({ identity_status: "VERIFIED" });
    for (const [tier, status] of [[1, "synced"], [2, "pending"], [3, "abandoned"]] as const) {
      await seedRow({ status, tier, lastError: "identity_simulated: stale reason" });
    }

    expect(await reviveSkippedCardKycSync(USER, "test")).toBe(0);
    expect((await rowState(1))?.status).toBe("synced");
    expect((await rowState(2))?.status).toBe("pending");
    expect((await rowState(3))?.status).toBe("abandoned");
  });

  it("refuses when the tier on the row was never actually granted", async () => {
    await seedUser({ identity_status: "VERIFIED", kyc_tier: 2 });
    await seedRow({ status: "skipped", tier: 3, lastError: "tier_not_reached: user is at tier 1" });

    expect(await reviveSkippedCardKycSync(USER, "test")).toBe(0);
    expect((await rowState(3))?.status).toBe("skipped");
  });

  it("revives that same tier-3 row once the tier is granted", async () => {
    await seedUser({ identity_status: "VERIFIED", kyc_tier: 3 });
    await seedRow({ status: "skipped", tier: 3, lastError: "tier_not_reached: user is at tier 1" });

    expect(await reviveSkippedCardKycSync(USER, "test")).toBe(1);
    expect((await rowState(3))?.status).toBe("pending");
  });
});

describe("deployment backfill conflict revival", () => {
  it("revives only genuinely verified configuration-skipped conflicts", async () => {
    await seedUser({ identity_status: "VERIFIED" });
    await seedRow({ status: "skipped", operation: "verified_tier_backfill", lastError: null, attempts: 7 });

    await client.query(VERIFIED_KYC_BACKFILL_SQL, ["pending", "swerv"]);

    const revived = await rowState();
    expect(revived).toMatchObject({ status: "pending", attempts: 0, last_error: null, due: true });
  });

  it("does not revive review or terminal skipped conflicts", async () => {
    await seedUser({ identity_status: "VERIFIED", kyc_tier: 3 });
    await seedRow({ status: "needs_review", tier: 2, operation: "verified_tier_backfill", lastError: "operator review" });
    await seedRow({ status: "skipped", tier: 3, operation: "verified_tier_backfill", lastError: "BVN has been used by another customer" });

    await client.query(VERIFIED_KYC_BACKFILL_SQL, ["pending", "swerv"]);

    expect((await rowState(2))?.status).toBe("needs_review");
    expect((await rowState(3))?.status).toBe("skipped");
  });
});

describe("retryCardKycNow still does its original job", () => {
  it("brings a waiting pending row forward", async () => {
    await seedUser({ identity_status: "VERIFIED" });
    await seedRow({ status: "pending" });
    await client.query(
      `UPDATE card_kyc_sync SET next_attempt_at = now() + interval '4 hours' WHERE user_id = $1`,
      [USER],
    );
    expect((await rowState())?.due).toBe(false);

    await retryCardKycNow(USER, "postcode_supplied");
    expect((await rowState())?.due).toBe(true);
  });

  it("survives a user who does not exist, without throwing", async () => {
    await expect(retryCardKycNow("nobody", "test")).resolves.toBeUndefined();
    await expect(reviveSkippedCardKycSync("nobody", "test")).resolves.toBe(0);
  });
});
