import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(__dirname, "../../../..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");

describe("durable Swerv backend contract", () => {
  it("commits genuine synchronous Tier 2 promotion and both outbox rows together", () => {
    const routes = read("artifacts/api-server/src/routes/routes.ts");
    const start = routes.indexOf('app.post("/api/kyc/nin"');
    const body = routes.slice(start, routes.indexOf('app.post("/api/kyc/address/upload"', start));
    const transaction = body.slice(body.indexOf("db.transaction"), body.indexOf("console.log(`[KYC]"));
    expect(transaction).toContain('identityStatus: "VERIFIED"');
    expect(transaction).toContain("enqueueCardKycSyncStrict(tx as any");
    expect(transaction).toContain("tier: 1");
    expect(transaction).toContain("tier: 2");
  });

  it("commits asynchronous account promotion and outbox insertion in one transaction", () => {
    const inbound = read("artifacts/api-server/src/webhooks/handleInboundWebhook.ts");
    const start = inbound.indexOf("export async function applyAccountUpgrade");
    const body = inbound.slice(start, inbound.indexOf("async function notifyCredit", start));
    const txStart = body.indexOf("db.transaction");
    const tx = body.slice(txStart, body.indexOf("return promoted", txStart));
    expect(tx).toContain(".update(users)");
    expect(tx).toContain("enqueueCardKycSyncStrict(tx as any");
  });

  it("backfills only genuinely verified identities and is idempotent", () => {
    const migration = read("artifacts/api-server/src/migrate_swerv.ts");
    expect(migration).toContain("u.bvn_verified IS TRUE");
    expect(migration).toContain("u.identity_status = 'VERIFIED'");
    expect(migration).toContain("ON CONFLICT (user_id, provider, tier) DO UPDATE");
    expect(migration).toContain("card_kyc_sync.status='skipped'");
    expect(migration).toContain("card_kyc_sync.last_error IS NULL");
    expect(migration).not.toMatch(/identity_status\s+IN\s*\([^)]*(SIMULATED|PENDING|FAILED)/i);
  });

  it("keeps the required migration fatal before workers are scheduled", () => {
    const app = read("artifacts/api-server/src/app.ts");
    const migrationAt = app.indexOf("await runSwervMigrations()");
    const schedulerAt = app.indexOf('name: "card-kyc-sync"');
    expect(migrationAt).toBeGreaterThan(-1);
    expect(schedulerAt).toBeGreaterThan(migrationAt);
    expect(app.slice(migrationAt - 80, migrationAt + 80)).not.toContain("catch");
  });

  it("verifies lease ownership immediately before non-idempotent provider calls", () => {
    const issuance = read("artifacts/api-server/src/cards/issuance.ts");
    const kyc = read("artifacts/api-server/src/cards/kycSync.ts");
    expect(issuance).toContain("STALE_ISSUANCE_CLAIM_BEFORE_PROVIDER_CALL");
    expect(issuance).toMatch(/claim_token=\$\{token\}[\s\S]{0,120}RETURNING id/);
    expect(kyc).toContain("STALE_KYC_CLAIM_BEFORE_PROVIDER_CALL");
    expect(kyc).toMatch(/claim_token=\$\{claimToken\}[\s\S]{0,120}RETURNING id/);
  });

  it("repairs wrong same-name critical indexes and verifies exact open-attempt semantics", async () => {
    process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
    const migration = await import("../migrate_swerv.js");
    const open = migration.CRITICAL_SWERV_UNIQUE_INDEXES.find((index) => index.name === "card_issuance_attempts_open_user_currency_idx")!;
    expect(migration.criticalIndexDefinitionMatches({
      table_name: "card_issuance_attempts", is_unique: true, columns: ["user_id", "currency"],
      predicate: "status <> ALL (ARRAY['SUCCEEDED'::text, 'REFUNDED'::text, 'NEEDS_REVIEW'::text])",
    }, open)).toBe(true);
    expect(migration.criticalIndexDefinitionMatches({
      table_name: "card_issuance_attempts", is_unique: true, columns: ["currency", "user_id"],
      predicate: "status <> ALL (ARRAY['SUCCEEDED'::text, 'REFUNDED'::text, 'NEEDS_REVIEW'::text])",
    }, open)).toBe(false);
    expect(migration.criticalIndexDefinitionMatches({
      table_name: "card_issuance_attempts", is_unique: true, columns: ["user_id", "currency"],
      predicate: "status NOT IN ('SUCCEEDED','REFUNDED','OUTCOME_UNKNOWN','NEEDS_REVIEW')",
    }, open)).toBe(false);
    const verifier = read("artifacts/api-server/verify-migrations.mjs");
    expect(verifier).toContain("exactCriticalIndexes");
    expect(verifier).toContain("pg_get_expr(idx.indpred, idx.indrelid)");
  });

  it("exposes a direct issuance drain and schedules it", () => {
    const worker = read("artifacts/api-server/src/cards/issuance.ts");
    const app = read("artifacts/api-server/src/app.ts");
    expect(worker).toContain("export async function drainCardIssuanceAttempts");
    expect(app).toContain('name: "card-issuance"');
    expect(app).toContain("drainCardIssuanceAttempts");
  });
});
