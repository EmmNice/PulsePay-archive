import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { IndeterminateOutcomeError, ProviderUnavailableError, ValidationError } from "../../payment/types/errors.js";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const client = new PGlite();
const testDb = drizzle(client);
vi.mock("../../db", () => ({ db: testDb }));

const provider = { createCard: vi.fn(), getCard: vi.fn() };
vi.mock("../../card_provider_adapter", () => ({
  createCard: (...args: any[]) => provider.createCard(...args),
  getCard: (...args: any[]) => provider.getCard(...args),
}));
vi.mock("../issuer", () => ({ cardIssuerName: () => "swerv" }));
vi.mock("../../kyc", () => ({ encryptPii: (v: string) => `enc:${v}` }));
const profiles = { build: vi.fn() };
vi.mock("../kycSync", () => ({
  buildVerifiedProfile: (...args: any[]) => profiles.build(...args),
}));
vi.mock("../../securityTelemetry", () => ({ logSecurityEvent: vi.fn().mockResolvedValue(undefined) }));
const emails = { created: vi.fn(), failed: vi.fn() };
vi.mock("../emails", () => ({
  emailCardCreated: (...args: any[]) => emails.created(...args),
  emailCardCreationFailed: (...args: any[]) => emails.failed(...args),
}));

const issuance = await import("../issuance.js");
const USER = "user-issuance";

async function reset() {
  await client.exec(`
    DROP TABLE IF EXISTS admin_audit_logs; DROP TABLE IF EXISTS card_transactions; DROP TABLE IF EXISTS card_issuance_attempts;
    DROP TABLE IF EXISTS virtual_cards; DROP TABLE IF EXISTS transactions; DROP TABLE IF EXISTS wallets; DROP TABLE IF EXISTS users;
    CREATE TABLE users(id varchar PRIMARY KEY, security_restriction text);
    CREATE TABLE wallets(id serial PRIMARY KEY,user_id varchar NOT NULL,balance numeric(10,2) NOT NULL);
    CREATE TABLE transactions(
      id serial PRIMARY KEY,wallet_transaction_reference uuid NOT NULL DEFAULT gen_random_uuid(),
      from_wallet_id integer,to_wallet_id integer,amount numeric(10,2),type text,direction text,status text,note text,
      gateway_transaction_reference text,available_balance_before numeric(12,2),available_balance_after numeric(12,2)
    );
    CREATE TABLE virtual_cards(
      id serial PRIMARY KEY,user_id varchar NOT NULL,card_id text NOT NULL UNIQUE,masked_number text,full_card_number_encrypted text,
      expiry_month text,expiry_year text,card_type text,currency text,balance numeric(10,2),name_on_card text,status text,
      sync_status text,provider text,created_at timestamp,updated_at timestamp
    );
    CREATE TABLE card_issuance_attempts(
      id uuid PRIMARY KEY,user_id varchar NOT NULL,provider text NOT NULL,currency text NOT NULL,network text,status text NOT NULL,
      idempotency_key text NOT NULL,request_fingerprint text NOT NULL,quote jsonb NOT NULL,issuance_fee_ngn numeric(14,2) NOT NULL,
      wallet_id integer NOT NULL,fee_transaction_id integer,refund_transaction_id integer,placeholder_card_id text NOT NULL,
      provider_card_id text,provider_reference text,attempts integer NOT NULL DEFAULT 0,next_attempt_at timestamp NOT NULL,
      claim_token uuid,lease_expires_at timestamp,last_error_code text,last_error text,provider_called_at timestamp,
      provider_accepted_at timestamp,completed_at timestamp,refunded_at timestamp,activation_review_after timestamp,
      completion_email_sent_at timestamp,refund_email_queued_at timestamp,
      notification_attempts integer NOT NULL DEFAULT 0,notification_next_attempt_at timestamp,
      resolution_action text,resolution_admin_id text,resolution_reason text,resolution_at timestamp,
      created_at timestamp,updated_at timestamp,UNIQUE(user_id,idempotency_key)
    );
    CREATE UNIQUE INDEX one_open ON card_issuance_attempts(user_id,currency) WHERE status NOT IN ('SUCCEEDED','REFUNDED','NEEDS_REVIEW');
    CREATE TABLE card_transactions(
      id serial PRIMARY KEY,card_id text,user_id varchar,amount numeric(10,4),currency text,type text,status text,description text,
      provider_name text,provider_reference text,provider_event_type text,source_amount_ngn numeric(14,2),
      fx_rate numeric(14,4),fx_base_rate numeric(14,4),fx_markup_rate numeric(10,6),fx_spread_ngn numeric(14,2)
    );
    CREATE UNIQUE INDEX issuance_ledger_once ON card_transactions(provider_reference) WHERE provider_event_type='ISSUANCE';
    CREATE TABLE admin_audit_logs(
      id serial PRIMARY KEY,admin_id text NOT NULL,admin_staff_id text,admin_name text,admin_email text NOT NULL,admin_role text NOT NULL,
      action text NOT NULL,category text NOT NULL,target_id text,target_type text,details text,ip_address text,user_agent text,created_at timestamp DEFAULT now()
    );
    INSERT INTO users VALUES ('${USER}'); INSERT INTO wallets(user_id,balance) VALUES ('${USER}',10000);
  `);
  vi.clearAllMocks();
  profiles.build.mockResolvedValue({ ok: true, profile: {
    phone: "08012345678", documentType: "NIN", documentNumber: "12345678901",
  }});
  emails.created.mockResolvedValue({ queued: true, duplicate: false });
  emails.failed.mockResolvedValue({ queued: true, duplicate: false });
  provider.createCard.mockResolvedValue({ cardId:"swerv-card-1",maskedNumber:"•••• 4242",fullCardNumber:"4111111111114242",expiryMonth:"12",expiryYear:"30",cardType:"VISA",currency:"USD",balance:0,status:"active",nameOnCard:"JANE DOE",providerRef:"swerv-card-1" });
}

function input(key = "client-key-123") {
  return { userId:USER,currency:"USD" as const,nameOnCard:"JANE DOE",idempotencyKey:key,requestFingerprint:"fp",
    quote:{ issuanceUsd:3 },issuanceFeeNgn:2500,feeLabel:"$3",maxPerCurrency:1,walletId:1,issuanceUsd:3 };
}

beforeAll(reset); beforeEach(reset);

describe("durable card issuance", () => {
  it("persists intent, placeholder and fee before returning the queued projection, and replays the same key", async () => {
    const first = await issuance.prepareCardIssuance(input());
    expect(first).toMatchObject({ code:"CARD_ISSUANCE_QUEUED",status:"QUEUED",currency:"USD",issuanceFeeNgn:2500 });
    expect((await client.query<any>("SELECT count(*)::int n FROM card_issuance_attempts")).rows[0].n).toBe(1);
    expect((await client.query<any>("SELECT count(*)::int n FROM virtual_cards WHERE status='pending'")).rows[0].n).toBe(1);
    expect((await client.query<any>("SELECT balance FROM wallets WHERE id=1")).rows[0].balance).toBe("7500.00");
    const replay = await issuance.prepareCardIssuance(input());
    expect(replay.issuanceId).toBe(first.issuanceId);
    expect((await client.query<any>("SELECT count(*)::int n FROM transactions")).rows[0].n).toBe(1);
  });

  it("serializes different keys to one open currency attempt", async () => {
    const settled = await Promise.allSettled([issuance.prepareCardIssuance(input("client-key-aaa")),issuance.prepareCardIssuance(input("client-key-bbb"))]);
    expect(settled.filter(x=>x.status==="fulfilled")).toHaveLength(1);
    expect((await client.query<any>("SELECT count(*)::int n FROM card_issuance_attempts")).rows[0].n).toBe(1);
  });

  it("does not call the provider after its issuance claim is replaced", async () => {
    await issuance.prepareCardIssuance(input("stale-call-fence"));
    let releaseProfile!: (value: any) => void;
    let profileStarted!: () => void;
    const started = new Promise<void>((resolve) => { profileStarted = resolve; });
    profiles.build.mockImplementationOnce(() => new Promise((resolve) => {
      releaseProfile = resolve;
      profileStarted();
    }));

    const draining = issuance.drainCardIssuanceAttempts();
    await started;
    const competingClaim = ["00000000-0000-4000", "8000-000000000002"].join("-");
    await client.query(
      "UPDATE card_issuance_attempts SET claim_token=$1::uuid,lease_expires_at=now()+interval '10 minutes'",
      [competingClaim],
    );
    releaseProfile({ ok: true, profile: { phone:"08012345678",documentType:"NIN",documentNumber:"12345678901" } });
    await draining;

    expect(provider.createCard).not.toHaveBeenCalled();
    expect((await client.query<any>("SELECT provider_called_at FROM card_issuance_attempts")).rows[0].provider_called_at).toBeNull();
  });

  it("worker succeeds once and records one card fee and one completion email", async () => {
    await issuance.prepareCardIssuance(input());
    const first = await issuance.drainCardIssuanceAttempts();
    const second = await issuance.drainCardIssuanceAttempts();
    expect(first.succeeded).toBe(1); expect(second.considered).toBe(0);
    expect(provider.createCard).toHaveBeenCalledTimes(1); expect(emails.created).toHaveBeenCalledTimes(1);
    expect((await client.query<any>("SELECT count(*)::int n FROM card_transactions")).rows[0].n).toBe(1);
    expect((await client.query<any>("SELECT status FROM card_issuance_attempts")).rows[0].status).toBe("SUCCEEDED");
    const replay = await issuance.prepareCardIssuance(input());
    expect(replay.status).toBe("SUCCEEDED");
    expect((await client.query<any>("SELECT count(*)::int n FROM transactions")).rows[0].n).toBe(1);
  });

  it("polls activation and projects the active provider state to the placeholder", async () => {
    provider.createCard.mockResolvedValueOnce({ cardId:"swerv-pending-1",maskedNumber:"•••• 1111",expiryMonth:"",expiryYear:"",cardType:"VISA",currency:"USD",balance:0,status:"pending",nameOnCard:"JANE DOE" });
    provider.getCard.mockResolvedValueOnce({ status:"active",maskedNumber:"•••• 1111",expiryMonth:"09",expiryYear:"31",cardType:"VISA",balance:0 });
    await issuance.prepareCardIssuance(input());
    await issuance.drainCardIssuanceAttempts();
    expect((await client.query<any>("SELECT status FROM card_issuance_attempts")).rows[0].status).toBe("AWAITING_ACTIVATION");
    await client.exec("UPDATE card_issuance_attempts SET next_attempt_at=now()");
    await issuance.drainCardIssuanceAttempts();
    expect((await client.query<any>("SELECT status FROM card_issuance_attempts")).rows[0].status).toBe("SUCCEEDED");
    expect((await client.query<any>("SELECT status,expiry_month FROM virtual_cards")).rows[0]).toMatchObject({ status:"active",expiry_month:"09" });
  });

  it("refunds a definite refusal exactly once", async () => {
    provider.createCard.mockRejectedValue(new ValidationError("swerv","refused"));
    await issuance.prepareCardIssuance(input());
    await issuance.drainCardIssuanceAttempts(); await issuance.drainCardIssuanceAttempts();
    expect((await client.query<any>("SELECT status FROM card_issuance_attempts")).rows[0].status).toBe("REFUNDED");
    expect((await client.query<any>("SELECT balance FROM wallets WHERE id=1")).rows[0].balance).toBe("10000.00");
    expect((await client.query<any>("SELECT count(*)::int n FROM transactions WHERE type='card_issuance_refund'")).rows[0].n).toBe(1);
    expect(emails.failed).toHaveBeenCalledTimes(1);
  });

  it("parks an ambiguous outcome without retry or refund", async () => {
    provider.createCard.mockRejectedValue(new ProviderUnavailableError("swerv","POST /cards outcome unknown"));
    await issuance.prepareCardIssuance(input());
    await issuance.drainCardIssuanceAttempts(); await issuance.drainCardIssuanceAttempts();
    expect(provider.createCard).toHaveBeenCalledTimes(1);
    expect((await client.query<any>("SELECT status FROM card_issuance_attempts")).rows[0].status).toBe("OUTCOME_UNKNOWN");
    expect((await client.query<any>("SELECT count(*)::int n FROM transactions WHERE type='card_issuance_refund'")).rows[0].n).toBe(0);
    expect((await client.query<any>("SELECT balance FROM wallets WHERE id=1")).rows[0].balance).toBe("7500.00");
    const [attempt] = (await client.query<any>("SELECT id FROM card_issuance_attempts")).rows;
    expect(await issuance.getIssuanceForOwner(attempt.id, USER)).toMatchObject({
      status: "OUTCOME_UNKNOWN",
      operationalState: { operatorActionRequired: true, automaticRetry: false, blocksNewIssuance: true },
    });
    const metadata = await issuance.issuanceMetadataForOwner(USER);
    expect(metadata.get(`ISSUANCE-${attempt.id}`)).toMatchObject({
      issuanceId: attempt.id, issuanceStatus: "OUTCOME_UNKNOWN", issuanceOperatorActionRequired: true,
    });
  });

  it("treats a 2xx response missing card_id as ambiguous and never refunds", async () => {
    provider.createCard.mockRejectedValue(new IndeterminateOutcomeError("swerv", "2xx missing card_id"));
    await issuance.prepareCardIssuance(input());
    await issuance.drainCardIssuanceAttempts();
    expect(provider.createCard).toHaveBeenCalledTimes(1);
    expect((await client.query<any>("SELECT status FROM card_issuance_attempts")).rows[0].status).toBe("OUTCOME_UNKNOWN");
    expect((await client.query<any>("SELECT count(*)::int n FROM transactions WHERE type='card_issuance_refund'")).rows[0].n).toBe(0);
  });

  it("keeps a known card in bounded activation review after a transient lookup failure", async () => {
    provider.createCard.mockResolvedValueOnce({ cardId:"swerv-pending-retry",maskedNumber:"•••• 3333",expiryMonth:"",expiryYear:"",cardType:"VISA",currency:"USD",balance:0,status:"pending",nameOnCard:"JANE DOE" });
    provider.getCard.mockRejectedValueOnce(new ProviderUnavailableError("swerv", "temporary GET outage"));
    await issuance.prepareCardIssuance(input("activation-get-retry"));
    await issuance.drainCardIssuanceAttempts();
    await client.exec("UPDATE card_issuance_attempts SET next_attempt_at=now()");
    await issuance.drainCardIssuanceAttempts();
    expect((await client.query<any>("SELECT status,attempts FROM card_issuance_attempts")).rows[0]).toMatchObject({ status:"AWAITING_ACTIVATION", attempts:1 });
    expect((await client.query<any>("SELECT count(*)::int n FROM transactions WHERE type='card_issuance_refund'")).rows[0].n).toBe(0);
  });

  it("moves overdue activation to review without another provider call or refund", async () => {
    provider.createCard.mockResolvedValueOnce({ cardId:"swerv-pending-2",maskedNumber:"•••• 2222",expiryMonth:"",expiryYear:"",cardType:"VISA",currency:"USD",balance:0,status:"pending",nameOnCard:"JANE DOE" });
    await issuance.prepareCardIssuance(input());
    await issuance.drainCardIssuanceAttempts();
    await client.exec("UPDATE card_issuance_attempts SET next_attempt_at=now(),activation_review_after=now()-interval '1 second'");
    await issuance.drainCardIssuanceAttempts();
    expect(provider.getCard).not.toHaveBeenCalled();
    expect((await client.query<any>("SELECT status,last_error_code FROM card_issuance_attempts")).rows[0]).toMatchObject({ status:"NEEDS_REVIEW",last_error_code:"ISSUER_ACTIVATION_REVIEW_REQUIRED" });
    expect((await client.query<any>("SELECT count(*)::int n FROM transactions WHERE type='card_issuance_refund'")).rows[0].n).toBe(0);
  });

  it("resolves activation review by refreshing the known card and refuses an unissued refund", async () => {
    provider.createCard.mockResolvedValueOnce({ cardId:"swerv-known-review",maskedNumber:"•••• 7070",expiryMonth:"",expiryYear:"",cardType:"VISA",currency:"USD",balance:0,status:"pending",nameOnCard:"JANE DOE" });
    const queued = await issuance.prepareCardIssuance(input("activation-admin-review"));
    await issuance.drainCardIssuanceAttempts();
    await client.exec("UPDATE card_issuance_attempts SET next_attempt_at=now(),activation_review_after=now()-interval '1 second'");
    await issuance.drainCardIssuanceAttempts();
    const actor = { id:"admin-card",email:"card-admin@example.com",role:"CARD" };
    await expect(issuance.approveAttestedIssuanceRefund({
      issuanceId:queued.issuanceId,providerDidNotIssue:true,reason:"PROVIDER_CONFIRMED_NOT_ISSUED",actor,
    })).rejects.toMatchObject({ code:"ISSUANCE_RESOLUTION_CONFLICT",httpStatus:422 });
    expect((await client.query<any>("SELECT balance FROM wallets WHERE id=1")).rows[0].balance).toBe("7500.00");

    provider.getCard.mockResolvedValueOnce({ cardId:"swerv-known-review",currency:"USD",nameOnCard:"JANE DOE",status:"active",maskedNumber:"•••• 7070",expiryMonth:"08",expiryYear:"33",cardType:"VISA",balance:0 });
    const linked = await issuance.linkConfirmedProviderCard({
      issuanceId:queued.issuanceId,providerCardId:"swerv-known-review",provider:"swerv",reason:"PROVIDER_CARD_CONFIRMED",actor,
    });
    expect(linked).toMatchObject({ status:"SUCCEEDED",card:{ card_id:"swerv-known-review",status:"active" } });
    expect((await client.query<any>("SELECT count(*)::int n FROM virtual_cards WHERE card_id='swerv-known-review'")).rows[0].n).toBe(1);
    expect((await client.query<any>("SELECT count(*)::int n FROM transactions WHERE type='card_issuance_refund'")).rows[0].n).toBe(0);
  });

  it("retries completion and refund notification enqueue until outbox acceptance", async () => {
    emails.created
      .mockResolvedValueOnce({ queued:false,duplicate:false,error:"db unavailable" })
      .mockResolvedValueOnce({ queued:false,duplicate:true });
    await issuance.prepareCardIssuance(input("email-created"));
    await issuance.drainCardIssuanceAttempts();
    expect((await client.query<any>("SELECT completion_email_sent_at FROM card_issuance_attempts")).rows[0].completion_email_sent_at).toBeNull();
    await client.exec("UPDATE card_issuance_attempts SET notification_next_attempt_at=now()");
    await issuance.drainCardIssuanceAttempts();
    expect((await client.query<any>("SELECT completion_email_sent_at FROM card_issuance_attempts")).rows[0].completion_email_sent_at).toBeTruthy();

    await client.exec("DELETE FROM card_issuance_attempts; DELETE FROM virtual_cards; DELETE FROM card_transactions; UPDATE wallets SET balance=10000");
    provider.createCard.mockRejectedValue(new ValidationError("swerv","refused"));
    emails.failed
      .mockResolvedValueOnce({ queued:false,duplicate:false,error:"db unavailable" })
      .mockResolvedValueOnce({ queued:true,duplicate:false });
    await issuance.prepareCardIssuance(input("email-refund"));
    await issuance.drainCardIssuanceAttempts();
    expect((await client.query<any>("SELECT refund_email_queued_at FROM card_issuance_attempts")).rows[0].refund_email_queued_at).toBeNull();
    await client.exec("UPDATE card_issuance_attempts SET notification_next_attempt_at=now()");
    await issuance.drainCardIssuanceAttempts();
    expect((await client.query<any>("SELECT refund_email_queued_at FROM card_issuance_attempts")).rows[0].refund_email_queued_at).toBeTruthy();
  });

  it("links a confirmed provider card once, validates ownership, and durably audits resolution", async () => {
    provider.createCard.mockRejectedValueOnce(new ProviderUnavailableError("swerv", "POST /cards outcome unknown"));
    const queued = await issuance.prepareCardIssuance(input("admin-link"));
    await issuance.drainCardIssuanceAttempts();
    provider.getCard.mockResolvedValue({
      cardId: "swerv-linked-1", currency: "USD", status: "active", maskedNumber: "•••• 9001",
      expiryMonth: "10", expiryYear: "32", cardType: "VISA", balance: 0,
    });
    const actor = { id:"admin-card",email:"card-admin@example.com",role:"CARD",staffId:"PP0001" };
    await expect(issuance.linkConfirmedProviderCard({ issuanceId:queued.issuanceId,providerCardId:"4111-1111-1111-1111",provider:"swerv",reason:"Provider dashboard confirms this exact card",actor }))
      .rejects.toMatchObject({ code:"PROVIDER_CARD_INVALID" });
    await expect(issuance.linkConfirmedProviderCard({ issuanceId:queued.issuanceId,providerCardId:"swerv-linked-1",provider:"swerv",reason:"Customer phone is 080 1234 5678",actor }))
      .rejects.toMatchObject({ code:"ISSUANCE_RESOLUTION_CONFLICT",httpStatus:400 });
    const first = await issuance.linkConfirmedProviderCard({ issuanceId:queued.issuanceId,providerCardId:"swerv-linked-1",provider:"swerv",reason:"PROVIDER_CARD_CONFIRMED",actor });
    const replay = await issuance.linkConfirmedProviderCard({ issuanceId:queued.issuanceId,providerCardId:"swerv-linked-1",provider:"swerv",reason:"PROVIDER_CARD_CONFIRMED",actor });
    expect(first).toMatchObject({ status:"SUCCEEDED",card:{ card_id:"swerv-linked-1",status:"active" } });
    expect(replay).toMatchObject({ status:"SUCCEEDED" });
    expect((await client.query<any>("SELECT count(*)::int n FROM card_transactions WHERE provider_event_type='ISSUANCE'")).rows[0].n).toBe(1);
    expect((await client.query<any>("SELECT count(*)::int n FROM admin_audit_logs WHERE action='CARD_ISSUANCE_LINK_PROVIDER_CARD'")).rows[0].n).toBe(1);
    const stored = (await client.query<any>("SELECT resolution_action,resolution_admin_id,resolution_reason FROM card_issuance_attempts")).rows[0];
    expect(stored).toMatchObject({ resolution_action:"LINK_PROVIDER_CARD",resolution_admin_id:"admin-card" });
    expect(JSON.stringify((await client.query<any>("SELECT details FROM admin_audit_logs")).rows)).not.toContain("9001");
  });

  it("links a confirmed pending provider card into bounded activation polling", async () => {
    provider.createCard.mockRejectedValueOnce(new ProviderUnavailableError("swerv", "POST /cards outcome unknown"));
    const queued = await issuance.prepareCardIssuance(input("admin-link-pending"));
    await issuance.drainCardIssuanceAttempts();
    provider.getCard
      .mockResolvedValueOnce({ cardId:"swerv-linked-pending",currency:"USD",nameOnCard:"JANE DOE",status:"pending",maskedNumber:"•••• 9010",balance:0 })
      .mockResolvedValueOnce({ cardId:"swerv-linked-pending",currency:"USD",nameOnCard:"JANE DOE",status:"active",maskedNumber:"•••• 9010",expiryMonth:"11",expiryYear:"32",cardType:"VISA",balance:0 });
    const linked = await issuance.linkConfirmedProviderCard({
      issuanceId:queued.issuanceId,providerCardId:"swerv-linked-pending",reason:"PROVIDER_CARD_CONFIRMED",
      actor:{ id:"admin-card",email:"card-admin@example.com",role:"CARD" },
    });
    expect(linked).toMatchObject({ status:"AWAITING_ACTIVATION" });
    await client.exec("UPDATE card_issuance_attempts SET next_attempt_at=now(),activation_review_after=now()-interval '1 second'");
    await issuance.drainCardIssuanceAttempts();
    expect((await client.query<any>("SELECT status FROM card_issuance_attempts")).rows[0].status).toBe("NEEDS_REVIEW");
    const refreshed = await issuance.linkConfirmedProviderCard({
      issuanceId:queued.issuanceId,providerCardId:"swerv-linked-pending",reason:"PROVIDER_CARD_CONFIRMED",
      actor:{ id:"admin-card",email:"card-admin@example.com",role:"CARD" },
    });
    expect(refreshed).toMatchObject({ status:"SUCCEEDED" });
    expect((await client.query<any>("SELECT count(*)::int n FROM card_transactions WHERE provider_event_type='ISSUANCE'")).rows[0].n).toBe(1);
    expect(provider.createCard).toHaveBeenCalledTimes(1);
  });

  it("rejects linking a provider card already owned by another local user", async () => {
    provider.createCard.mockRejectedValueOnce(new ProviderUnavailableError("swerv", "POST /cards outcome unknown"));
    const queued = await issuance.prepareCardIssuance(input("admin-link-owner"));
    await issuance.drainCardIssuanceAttempts();
    await client.exec("INSERT INTO users VALUES ('other-user'); INSERT INTO virtual_cards(user_id,card_id,currency,status) VALUES ('other-user','swerv-owned','USD','active')");
    provider.getCard.mockResolvedValue({ cardId:"swerv-owned",currency:"USD",status:"active",balance:0 });
    await expect(issuance.linkConfirmedProviderCard({
      issuanceId:queued.issuanceId,providerCardId:"swerv-owned",reason:"PROVIDER_CARD_CONFIRMED",
      actor:{ id:"admin-card",email:"card-admin@example.com",role:"CARD" },
    })).rejects.toMatchObject({ code:"PROVIDER_CARD_ALREADY_LINKED" });
  });

  it("requires explicit non-issuance attestation and refunds once under concurrent replay", async () => {
    provider.createCard.mockRejectedValueOnce(new ProviderUnavailableError("swerv", "POST /cards outcome unknown"));
    const queued = await issuance.prepareCardIssuance(input("admin-refund"));
    await issuance.drainCardIssuanceAttempts();
    const actor = { id:"admin-finance",email:"finance-admin@example.com",role:"FINANCE",staffId:"PP0002" };
    await expect(issuance.approveAttestedIssuanceRefund({ issuanceId:queued.issuanceId,providerDidNotIssue:false,reason:"PROVIDER_CONFIRMED_NOT_ISSUED",actor }))
      .rejects.toMatchObject({ code:"REFUND_ATTESTATION_REQUIRED" });
    const outcomes = await Promise.all([
      issuance.approveAttestedIssuanceRefund({ issuanceId:queued.issuanceId,providerDidNotIssue:true,reason:"PROVIDER_CONFIRMED_NOT_ISSUED",actor }),
      issuance.approveAttestedIssuanceRefund({ issuanceId:queued.issuanceId,providerDidNotIssue:true,reason:"PROVIDER_CONFIRMED_NOT_ISSUED",actor }),
    ]);
    expect(outcomes).toHaveLength(2);
    expect((await client.query<any>("SELECT balance FROM wallets WHERE id=1")).rows[0].balance).toBe("10000.00");
    expect((await client.query<any>("SELECT count(*)::int n FROM transactions WHERE type='card_issuance_refund'")).rows[0].n).toBe(1);
    expect((await client.query<any>("SELECT count(*)::int n FROM admin_audit_logs WHERE action='CARD_ISSUANCE_ATTEST_NO_PROVIDER_CARD_AND_REFUND'")).rows[0].n).toBe(1);
    expect((await client.query<any>("SELECT status,resolution_action FROM card_issuance_attempts")).rows[0]).toMatchObject({ status:"REFUNDED",resolution_action:"ATTEST_NO_PROVIDER_CARD_AND_REFUND" });
  });

  it("lists review attempts without card credentials", async () => {
    provider.createCard.mockRejectedValueOnce(new ProviderUnavailableError("swerv", "POST /cards outcome unknown"));
    await issuance.prepareCardIssuance(input("admin-queue"));
    await issuance.drainCardIssuanceAttempts();
    const queue = await issuance.issuanceReviewQueue();
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({ userId:USER,status:"OUTCOME_UNKNOWN",provider:"swerv",currency:"USD" });
    expect(JSON.stringify(queue)).not.toContain("4111111111114242");
    expect(queue[0]).not.toHaveProperty("maskedNumber");
  });

  it("rejects malformed issuance IDs before a database cast", async () => {
    expect(issuance.isValidIssuanceId("not-a-uuid")).toBe(false);
    await expect(issuance.getIssuanceForOwner("not-a-uuid", USER)).resolves.toBeNull();
  });
});
