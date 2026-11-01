import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The REAL onboarding KYC routes (registerRoutes: /api/kyc/tier1, /api/kyc/verify-otp,
 * /api/kyc/nin) over HTTP, against the full schema in PGlite. Only 9PSB is stubbed — the
 * PaymentService calls whose answers a test must choose. Proves the vault hooks fire at the right
 * points with the right data, and only there.
 */

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.SESSION_SECRET = "k".repeat(48);
// The Tier 1 route asserts a real-format key before it encrypts the BVN (test-only value).
process.env.KYC_ENCRYPTION_KEY = "ab".repeat(32);
delete process.env.ALLOW_TEST_MODE;

const schema = await import("@workspace/db");
const client = new PGlite();
const testDb = drizzle(client, { schema });
const pool = {
  query: async (text: string, params?: unknown[]) => client.query(text, params as never[]),
  connect: async () => ({ query: (t: string, p?: unknown[]) => client.query(t, p as never[]), release: () => {} }),
};
vi.mock("../../db", () => ({ get db() { return testDb; }, pool }));
vi.mock("../../db.js", () => ({ get db() { return testDb; }, pool }));
vi.mock("../../rateLimitStore", () => ({ sharedRateLimitStore: () => undefined, rateLimitCounterSnapshot: async () => [] }));
vi.mock("../../rateLimitStore.js", () => ({ sharedRateLimitStore: () => undefined, rateLimitCounterSnapshot: async () => [] }));
vi.mock("../../psb-waas", async (orig) => ({ ...(await orig<Record<string, unknown>>()), psbWaasEnabled: true }));

const psb = vi.hoisted(() => ({
  verifyBvn: null as null | ((p: any) => Promise<any>),
  completeIdentityOtp: null as null | ((ref: string, otp: string) => Promise<any>),
  upgradeWalletTier: null as null | ((p: any) => Promise<any>),
  calls: [] as Array<{ fn: string; args: any }>,
}));
vi.mock("../../payment", async (orig) => {
  const actual = await orig<Record<string, any>>();
  const real = actual.PaymentService;
  const stubbed = Object.create(null);
  for (const key of Object.keys(real)) stubbed[key] = (real as any)[key];
  stubbed.verifyBvn = async (p: any) => (psb.calls.push({ fn: "verifyBvn", args: p }), psb.verifyBvn!(p));
  stubbed.completeIdentityOtp = async (r: string, o: string) => (psb.calls.push({ fn: "completeIdentityOtp", args: { r, o } }), psb.completeIdentityOtp!(r, o));
  stubbed.upgradeWalletTier = async (p: any) => (psb.calls.push({ fn: "upgradeWalletTier", args: p }), psb.upgradeWalletTier!(p));
  return { ...actual, PaymentService: stubbed };
});

const BVN = "22212345678";
const NIN = "70123456789";
const USER = "kyc-route-user-0001";

let server: Server;
let base = "";

beforeAll(async () => {
  const requireFromDb = createRequire(join(import.meta.dirname, "..", "..", "..", "..", "..", "lib", "db", "package.json"));
  const kit = requireFromDb("drizzle-kit/api") as any;
  const statements: string[] = await kit.generateMigration(kit.generateDrizzleJson({}), kit.generateDrizzleJson(schema));
  for (const st of statements) await client.exec(st);
  const { IDENTITY_VAULT_DDL } = await import("../../migrate_identity_vault");
  for (const st of IDENTITY_VAULT_DDL) await client.exec(st);

  const { registerRoutes } = await import("../../routes/routes");
  const app = express();
  // Each test presents its own client address, so the REAL per-IP otpLimiter (5 per 10 minutes)
  // stays in force without one test's calls exhausting the next test's budget.
  app.set("trust proxy", true);
  app.use(express.json({ limit: "6mb" }));
  // Test identity: a signed-in customer, as the session middleware would produce.
  app.use((req: any, _res, next) => {
    const id = req.header("x-test-user");
    req.session = id ? { userId: id, id: `sess-${id}`, save: (cb: any) => cb?.(), regenerate: (cb: any) => cb?.() } : {};
    next();
  });
  server = createServer(app);
  await registerRoutes(server, app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const addr = server.address();
  base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
}, 180_000);

afterAll(async () => {
  await new Promise<void>((r) => server?.close(() => r()));
});

let ipSeq = 1;
beforeEach(async () => {
  psb.calls.length = 0;
  clientIp = `198.51.100.${++ipSeq}`;
  for (const t of [
    "identity_records", "identity_verification_events", "identity_submission_snapshots",
    "identity_verification_sessions", "virtual_accounts", "users",
  ]) {
    await client.exec(`DELETE FROM ${t}`);
  }
  await client.query(
    `INSERT INTO users (id, email, first_name, last_name, phone, kyc_tier, date_of_birth, onboarding_step)
     VALUES ($1, 'ada@example.com', 'Ada', 'Obi', '08012345678', 0, '1990-05-05', 'COMPLETE')`,
    [USER],
  );
});

let clientIp = "198.51.100.1";
async function post(path: string, body: unknown) {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-test-user": USER, "x-forwarded-for": clientIp },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, text };
}

const settle = () => new Promise((r) => setTimeout(r, 150));
const q = async (sql: string, p: unknown[] = []) => (await client.query<any>(sql, p)).rows;
const vault = () => q(`SELECT * FROM identity_records WHERE user_id = $1`, [USER]);
const events = () => q(`SELECT kind, outcome, reason_code, confirmation_source, dedupe_key FROM identity_verification_events WHERE user_id = $1 ORDER BY created_at`, [USER]);

const tier1 = { bvn: BVN, dateOfBirth: "1990-05-05", phone: "08012345678", gender: "female" };

describe("Tier 1 FACIAL: 9PSB's synchronous SUCCESS creates the vault record", () => {
  it("writes the record with ONLY what 9PSB returned, after the account update", async () => {
    psb.verifyBvn = async (p) => ({
      bvn: p.bvn, verified: true, status: "SUCCESS", firstName: "Ada", lastName: "Obi", dateOfBirth: "1990-05-05",
      // The DTO's phone falls back to the submitted number; 9PSB itself returned none.
      phoneNumber: p.mobileNo,
      meta: {
        transactionRef: p.transactionRef, gender: "Female", identityNo: BVN, identityType: "BVN",
        providerProfile: { firstName: "Ada", lastName: "Obi", dateOfBirth: "1990-05-05", gender: "Female" },
      },
    });
    const res = await post("/api/kyc/tier1", { ...tier1, image: "aGVsbG8=" });
    expect(res.status, res.text).toBe(200);
    await settle();
    const [rec] = await vault();
    expect(rec).toMatchObject({ bvn_status: "VERIFIED", bvn_last4: "5678", bvn_confirmation_source: "PROVIDER_RESPONSE" });
    const { decryptVerifiedProfile } = await import("../identityVault");
    const profile = decryptVerifiedProfile(rec.verified_profile_encrypted);
    expect(profile).toEqual({ firstName: "Ada", lastName: "Obi", dateOfBirth: "1990-05-05", gender: "Female" });
    expect(profile).not.toHaveProperty("phoneNumber");
    const ref = psb.calls.find((c) => c.fn === "verifyBvn")!.args.transactionRef;
    expect((await events())[0]).toMatchObject({ kind: "BVN", outcome: "PASSED", dedupe_key: `BVN:PASSED:${ref}` });
  });

  it("a 9PSB rejection: Tier 1 refused, no vault record, history only", async () => {
    psb.verifyBvn = async (p) => ({ bvn: p.bvn, verified: false, status: "FAILED", message: "BVN details do not match", meta: {} });
    const res = await post("/api/kyc/tier1", { ...tier1, image: "aGVsbG8=" });
    expect(res.status).toBe(400);
    await settle();
    expect(await vault()).toHaveLength(0);
    expect((await events())[0]).toMatchObject({ kind: "BVN", outcome: "FAILED", reason_code: "NOT_VERIFIED" });
    expect((await q(`SELECT bvn_verified FROM users WHERE id = $1`, [USER]))[0].bvn_verified).toBe(false);
  });

  it("9PSB returning a different BVN: Tier 1 REFUSED, no vault record, and the sweeper cannot revive it", async () => {
    psb.verifyBvn = async (p) => ({
      bvn: p.bvn, verified: true, status: "SUCCESS", meta: { transactionRef: p.transactionRef, identityNo: "22299999999", identityType: "BVN", providerProfile: {} },
    });
    const res = await post("/api/kyc/tier1", { ...tier1, image: "aGVsbG8=" });
    expect(res.status).toBe(400);
    expect(res.text).not.toContain("22299999999");
    await settle();
    const [u] = await q(`SELECT bvn_verified, kyc_tier, identity_status FROM users WHERE id = $1`, [USER]);
    expect(u).toEqual({ bvn_verified: false, kyc_tier: 0, identity_status: "FAILED" });
    expect(await vault()).toHaveLength(0);
    expect((await events()).map((e) => e.reason_code)).toContain("PROVIDER_NUMBER_MISMATCH");
    const { sweepMissingBvnConfirmations } = await import("../identityVault");
    await client.query(`UPDATE identity_verification_sessions SET updated_at = now() - interval '10 minutes'`);
    expect(await sweepMissingBvnConfirmations()).toBe(0);
    expect(await vault()).toHaveLength(0);
  });

  it("OTP path: 9PSB verifying a different BVN at verify-otp is refused the same way", async () => {
    psb.verifyBvn = async (p) => ({ bvn: p.bvn, verified: false, status: "PENDING", meta: { transactionRef: p.transactionRef, maskedPhone: "080****5678" } });
    await post("/api/kyc/tier1", tier1);
    const ref = psb.calls.find((c) => c.fn === "verifyBvn")!.args.transactionRef;
    psb.completeIdentityOtp = async () => ({ verified: true, identity: { validated: true, type: "BVN", identityNo: "22299999999" } });
    const res = await post("/api/kyc/verify-otp", { transactionRef: ref, otp: "123456" });
    expect(res.status).toBe(400);
    await settle();
    expect((await q(`SELECT bvn_verified FROM users WHERE id = $1`, [USER]))[0].bvn_verified).toBe(false);
    expect(await vault()).toHaveLength(0);
  });
});

describe("Tier 1 OTP: pending until verify-otp SUCCESS", () => {
  it("PENDING_OTP creates nothing; verify-otp SUCCESS creates the record", async () => {
    psb.verifyBvn = async (p) => ({ bvn: p.bvn, verified: false, status: "PENDING", meta: { transactionRef: p.transactionRef, maskedPhone: "080****5678" } });
    const start = await post("/api/kyc/tier1", tier1);
    expect(start.status).toBe(202);
    await settle();
    expect(await vault()).toHaveLength(0);
    expect(await events()).toHaveLength(0);

    const ref = psb.calls.find((c) => c.fn === "verifyBvn")!.args.transactionRef;
    psb.completeIdentityOtp = async () => ({ verified: false, responseCode: "41", message: "Invalid OTP" });
    expect((await post("/api/kyc/verify-otp", { transactionRef: ref, otp: "000000" })).status).toBe(400);
    await settle();
    expect(await vault()).toHaveLength(0);

    psb.completeIdentityOtp = async () => ({
      verified: true,
      identity: { validated: true, type: "BVN", identityNo: BVN, firstName: "Ada", lastName: "Obi", gender: "Female", phoneNumber: "08012345678" },
    });
    const done = await post("/api/kyc/verify-otp", { transactionRef: ref, otp: "123456" });
    expect(done.status).toBe(200);
    await settle();
    const [rec] = await vault();
    expect(rec).toMatchObject({ bvn_status: "VERIFIED", bvn_provider_ref: ref });
    expect((await events()).find((e) => e.outcome === "PASSED")).toMatchObject({ dedupe_key: `BVN:PASSED:${ref}` });
  });
});

describe("Tier 2: the NIN sent to 9PSB is snapshotted before the call", () => {
  beforeEach(async () => {
    await client.query(
      `UPDATE users SET kyc_tier = 1, bvn_verified = true, identity_status = 'VERIFIED', bvn_encrypted = $2 WHERE id = $1`,
      [USER, (await import("../../piiCrypto")).encryptPii(BVN)],
    );
    await client.query(
      `INSERT INTO virtual_accounts (user_id, account_reference, account_name, account_number, bank_name, provider, is_active)
       VALUES ($1, 'ref-1', 'Ada Obi', '1100090121', '9 Payment Service Bank', 'psb', true)`,
      [USER],
    );
    await client.query(`INSERT INTO identity_records (user_id, bvn_status, bvn_provider, kyc_status) VALUES ($1, 'VERIFIED', '9psb', 'VERIFIED')`, [USER]);
  });

  const tier2Body = {
    idType: "1",
    idNumber: NIN,
    nin: NIN,
    phone: "08012345678",
    postalCode: "100001",
    documents: { address: "1 Marina", city: "Lagos", state: "Lagos", lga: "Lagos Island", country: "Nigeria" },
  };

  it("PENDING at 9PSB: snapshot written, no NIN record yet", async () => {
    psb.upgradeWalletTier = async () => ({ status: "PENDING", message: "Upgrade pending review" });
    const res = await post("/api/kyc/nin", tier2Body);
    expect([200, 202]).toContain(res.status);
    await settle();
    const snaps = await q(`SELECT kind, account_number, attempt_at FROM identity_submission_snapshots WHERE user_id = $1`, [USER]);
    expect(snaps).toHaveLength(1);
    const [va] = await q(`SELECT provider_upgrade_requested_at FROM virtual_accounts WHERE user_id = $1`, [USER]);
    expect(new Date(snaps[0].attempt_at).getTime()).toBe(new Date(va.provider_upgrade_requested_at).getTime());
    expect((await vault())[0].nin_status).toBe("NONE");
  });

  it("synchronous SUCCESS: NIN record from the snapshot, keyed to the attempt (a later webhook would dedupe)", async () => {
    psb.upgradeWalletTier = async () => ({ status: "SUCCESS", message: "Account upgraded to tier2" });
    const res = await post("/api/kyc/nin", tier2Body);
    expect(res.status, res.text).toBe(200);
    await settle();
    const [rec] = await vault();
    expect(rec).toMatchObject({ nin_status: "VERIFIED", nin_last4: "6789", nin_confirmation_source: "PROVIDER_RESPONSE" });
    const [va] = await q(`SELECT provider_upgrade_requested_at FROM virtual_accounts WHERE user_id = $1`, [USER]);
    const { upgradeDedupeKey } = await import("../identityVault");
    expect((await events()).find((e) => e.kind === "NIN")).toMatchObject({
      outcome: "PASSED",
      dedupe_key: upgradeDedupeKey("PASSED", "1100090121", new Date(va.provider_upgrade_requested_at)),
    });
  });

  it("a 9PSB decline: no NIN record, a FAILED event for that attempt, and the customer can submit again", async () => {
    psb.upgradeWalletTier = async () => ({ status: "FAILED", message: "NIN does not match BVN" });
    expect((await post("/api/kyc/nin", tier2Body)).status).toBe(400);
    await settle();
    expect((await vault())[0].nin_status).toBe("NONE");
    expect((await events()).filter((e) => e.kind === "NIN")).toEqual([expect.objectContaining({ outcome: "FAILED", confirmation_source: "PROVIDER_RESPONSE" })]);
    psb.upgradeWalletTier = async () => ({ status: "SUCCESS", message: "Account upgraded to tier2" });
    expect((await post("/api/kyc/nin", tier2Body)).status).toBe(200);
    await settle();
    expect((await vault())[0].nin_status).toBe("VERIFIED");
  });
});
