/**
 * A `skipped` card-KYC row must not be a life sentence.
 *
 * ## The defect, found on a live customer
 *
 * `card_kyc_sync` for a real tier-2 customer:
 *
 *     status  = skipped
 *     tier    = 2
 *     error   = identity_simulated: identityStatus is SIMULATED — the identity was never
 *               checked against the provider
 *
 * She had been granted a sandbox identity, so the sync correctly refused to assert to a licensed card
 * issuer that PulsePay had verified her. She was later reconciled against 9PSB and is now genuinely
 * `VERIFIED` — and the row stayed `skipped`. `provider_customers` had no entry for her at all: no
 * issuer customer, no card, and nothing in the system was ever going to try again. From her side, Card
 * KYC in the admin panel simply showed nothing, for ever.
 *
 * Two mechanisms combined to strand it, each defensible alone:
 *
 *   - `retryCardKycNow` moves rows `IN ('pending', 'failed')`. A skipped row is not in that set.
 *   - `enqueueCardKycSync` is `ON CONFLICT (user_id, provider, tier) DO NOTHING`, so calling it again
 *     after the upgrade changed nothing whatsoever.
 *
 * `syncOne`'s own documentation already promised the missing behaviour — "the document has to be
 * verified first, and only then will this tier be re-queued" — and no code re-queued it.
 *
 * ## Why this test needs a real database
 *
 * The two conditions that decide a revival are both SQL-shaped and invisible to a source assertion:
 * which `status` values an UPDATE reaches, and whether a prefix match on `last_error` selects the
 * right rows. The original bug WAS a WHERE clause. A test that reads the source would have passed
 * against the broken version, because the broken version looked entirely reasonable.
 *
 * PGlite rather than a live server: this needs real SQL semantics, not a real deployment.
 */

import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
// A configured issuer, so `enqueueCardKycSync` writes `pending` rather than `skipped`.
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

/*
 * The issuer is never called by these tests — every case stops at the queue row — but the module
 * resolves an issuer at import time, so it is stubbed to keep the test hermetic and to make it
 * obvious that a revival submits nothing by itself. Submission is the drainer's job.
 */
vi.mock("../cards/issuer", () => ({
  cardIssuerName: () => "swerv",
  cardIssuingConfigured: () => true,
  cardIssuerFor: () => {
    throw new Error("the issuer must not be called while merely re-queueing a row");
  },
}));

/*
 * Only `decryptPii`, and only so the seeded document number is readable without a key.
 * `buildVerifiedProfile` refuses tier 2 outright when it cannot read a stored identity document, and
 * that refusal is a real one — it is just not the refusal under test here. Everything else in `../kyc`
 * is left intact.
 */
vi.mock("../kyc", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  decryptPii: (value: string) => String(value).replace(/^plain:/, ""),
}));

const { reviveSkippedCardKycSync, retryCardKycNow, enqueueCardKycSync } = await import(
  "../cards/kycSync"
);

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
    // Readable through the stubbed `decryptPii`. Tier 2 refuses without a stored document.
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

async function seedRow(patch: { status: string; tier?: number; lastError?: string | null; attempts?: number }) {
  await client.query(
    `INSERT INTO card_kyc_sync (user_id, provider, tier, status, attempts, last_error, next_attempt_at, created_at, updated_at)
     VALUES ($1, 'swerv', $2, $3, $4, $5, now(), now(), now())`,
    [USER, patch.tier ?? 2, patch.status, patch.attempts ?? 0, patch.lastError ?? null],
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
  /*
   * Only the columns these two functions touch. A faithful copy of the whole `users` table would be
   * a hundred columns of noise and would drift from the real schema anyway; what matters here is the
   * status transitions, and `buildVerifiedProfile` is exercised against real values for the fields it
   * actually reads.
   */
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
    /*
     * The refusal must keep holding while its cause holds. This is the direction that protects the
     * licensed issuer: PulsePay does not assert a verification it has not performed, and a revival
     * mechanism that ignores that would be worse than the stranding it fixes.
     */
    await seedUser({ identity_status: "SIMULATED" });
    await seedRow({ status: "skipped", lastError: SIMULATED_SKIP });

    expect(await reviveSkippedCardKycSync(USER, "test")).toBe(0);
    expect((await rowState())?.status).toBe("skipped");
  });

  it("is revived once the identity is genuinely verified", async () => {
    // Her actual situation after the 9PSB reconciliation.
    await seedUser({ identity_status: "VERIFIED" });
    await seedRow({ status: "skipped", lastError: SIMULATED_SKIP });

    expect(await reviveSkippedCardKycSync(USER, "test")).toBe(1);
    const row = await rowState();
    expect(row?.status).toBe("pending");
    expect(row?.due).toBe(true);
    // The reason is cleared: keeping it would leave the card screen quoting a refusal that no longer applies.
    expect(row?.last_error).toBeNull();
  });

  it("is not revived by a second enqueue, which is what made this invisible", async () => {
    /*
     * Pinning the mechanism that hid the bug. `ON CONFLICT DO NOTHING` means the obvious fix — "just
     * queue it again" — silently does nothing at all, which is why the row survived several upgrade
     * paths untouched.
     */
    await seedUser({ identity_status: "VERIFIED" });
    await seedRow({ status: "skipped", lastError: SIMULATED_SKIP });

    await enqueueCardKycSync({ userId: USER, tier: 2, reason: "test_reenqueue" });
    expect((await rowState())?.status).toBe("skipped");

    // Only the revival moves it.
    await retryCardKycNow(USER, "test");
    expect((await rowState())?.status).toBe("pending");
  });

  it("resets attempts, because the row never spent them on the provider", async () => {
    /*
     * A skip happens BEFORE the issuer is called. Carrying a count from some unrelated earlier failure
     * would shorten the retry budget for what is effectively a first submission, and could abandon it
     * on its first real attempt.
     */
    await seedUser({ identity_status: "VERIFIED" });
    await seedRow({ status: "skipped", lastError: SIMULATED_SKIP, attempts: 9 });

    await reviveSkippedCardKycSync(USER, "test");
    expect((await rowState())?.attempts).toBe(0);
  });
});

describe("what must never be revived", () => {
  it("leaves an issuer-side identity collision alone", async () => {
    /*
     * "BVN has been used by another customer" is recorded WITHOUT a refusal prefix, because it comes
     * from the provider rather than from `buildVerifiedProfile`. It needs an operator to free the
     * duplicate registration; reviving it would loop the row through skip → revive → skip on every
     * profile save, re-hitting the provider each time, and would bury the one message that tells a
     * human what to do.
     */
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
    // Also provider-worded and also prefix-free, for the same reason.
    await seedUser({ identity_status: "VERIFIED" });
    await seedRow({
      status: "skipped",
      lastError:
        "Key: 'CustomerKycInput.Tier2.Document' Error:Field validation for 'Document' failed on the 'required' tag — swerv requires a verified identity document for this tier",
    });

    expect(await reviveSkippedCardKycSync(USER, "test")).toBe(0);
  });

  it("leaves a row skipped for an unconfigured issuer alone", async () => {
    // "swerv is not configured" is an environment fact, not a customer one, and carries no prefix.
    await seedUser({ identity_status: "VERIFIED" });
    await seedRow({ status: "skipped", lastError: "swerv is not configured" });

    expect(await reviveSkippedCardKycSync(USER, "test")).toBe(0);
  });

  it("does not touch synced, pending, failed or abandoned rows", async () => {
    /*
     * A revived `synced` row would re-submit KYC that the issuer has already accepted; a revived
     * `abandoned` row would erase the state an operator is meant to act on.
     */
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
    /*
     * Both conditions are required, not either: the reason is revivable AND the check that produced it
     * now passes. A tier-3 row for a tier-2 customer must stay put however old its reason is.
     */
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
    // It runs on response paths whose real job is something else; it must never be able to fail one.
    await expect(retryCardKycNow("nobody", "test")).resolves.toBeUndefined();
    await expect(reviveSkippedCardKycSync("nobody", "test")).resolves.toBe(0);
  });
});
