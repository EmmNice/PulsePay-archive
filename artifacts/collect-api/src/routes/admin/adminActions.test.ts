/**
 * Privileged admin write actions.
 *
 * The valuable assertions in this file are the refusals. A suite that only proved
 * "suspend sets the state to suspended" would pass against an implementation that let
 * a support agent suspend a merchant, that left production access working, or that
 * silently edited a discrepancy's amounts to make it balance.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestDatabase, createTestDatabase, seedBusiness } from "../../__tests__/support/database.js";
import {
  TEST_ORIGIN,
  TEST_PEPPER,
  type TestApp,
  createTestApp,
  drainBackground,
} from "../../__tests__/support/http.js";
import { seedStaff, signInStaff, staffCookie } from "../../__tests__/support/staff.js";
import { issueApiKey } from "../../auth/apiKeys.js";
import { sql } from "drizzle-orm";

let database: TestDatabase;
let app: TestApp;
let opsToken: string;
let supportToken: string;
let financeToken: string;
let complianceToken: string;
let superToken: string;
let sequence = 0;

/** A fresh approved, live-enabled merchant, so each test owns its own subject. */
async function freshMerchant(): Promise<{ id: number; publicId: string }> {
  sequence += 1;
  const id = await seedBusiness(database, {
    legalName: `Action Test ${sequence} Ltd`,
    onboardingState: "approved",
    liveEnabled: true,
  });
  const rows = await database.query<{ public_id: string }>(
    "SELECT public_id FROM collect.businesses WHERE id = $1",
    [id],
  );
  return { id, publicId: rows[0]!.public_id };
}

const REASON = "Investigated under ticket OPS-4471 and confirmed with the risk team.";

beforeAll(async () => {
  database = await createTestDatabase();
  app = createTestApp(database);

  opsToken = await signInStaff(app, await seedStaff(database, { role: "operations" }), {
    database,
    origin: TEST_ORIGIN,
  });
  supportToken = await signInStaff(app, await seedStaff(database, { role: "support" }), {
    database,
    origin: TEST_ORIGIN,
  });
  financeToken = await signInStaff(app, await seedStaff(database, { role: "finance" }), {
    database,
    origin: TEST_ORIGIN,
  });
  complianceToken = await signInStaff(app, await seedStaff(database, { role: "compliance" }), {
    database,
    origin: TEST_ORIGIN,
  });
  superToken = await signInStaff(app, await seedStaff(database, { role: "super_admin" }), {
    database,
    origin: TEST_ORIGIN,
  });
}, 150_000);

afterAll(async () => {
  await drainBackground();
  await database?.close();
});

// ---------------------------------------------------------------------------
// Authorization on writes
// ---------------------------------------------------------------------------

describe("write actions are authorized by role, server-side", () => {
  it("refuses support entirely — it holds no write permission at all", async () => {
    const merchant = await freshMerchant();
    const response = await app.send(
      "POST",
      `/v1/admin/merchants/${merchant.publicId}/suspend`,
      { origin: TEST_ORIGIN, headers: staffCookie(supportToken), body: { reason: REASON } },
    );
    expect(response.status).toBe(403);
  });

  it("refuses finance a Super-Admin-only configuration action", async () => {
    /*
     * The requirement asks specifically that Finance cannot perform Super-Admin-only
     * actions. `admin:config:write` is held by super_admin alone, so currency
     * enablement is the concrete case.
     */
    const response = await app.send("POST", "/v1/admin/config/currencies/USD", {
      origin: TEST_ORIGIN,
      headers: staffCookie(financeToken),
      body: { enabled: true, reason: REASON },
    });
    expect(response.status).toBe(403);
  });

  it("refuses operations a Finance-only action", async () => {
    // Symmetry matters: operations is not a superset of finance. Fee configuration is
    // finance's, and operations does not hold it.
    const response = await app.send("GET", "/v1/admin/fees/rules", {
      headers: staffCookie(opsToken),
    });
    expect(response.status).toBe(403);
  });

  it("separates verification from lifecycle, so neither role inherits the other", async () => {
    const merchant = await freshMerchant();

    /*
     * Compliance reviews KYB (`admin:merchants:verify`) but cannot suspend
     * (`admin:merchants:write`). Operations is the mirror image. If one permission
     * covered both, a compliance reviewer could suspend a merchant and an operator
     * could approve verification — two decisions with different oversight.
     */
    const complianceSuspend = await app.send(
      "POST",
      `/v1/admin/merchants/${merchant.publicId}/suspend`,
      { origin: TEST_ORIGIN, headers: staffCookie(complianceToken), body: { reason: REASON } },
    );
    expect(complianceSuspend.status).toBe(403);

    const opsVerify = await app.send(
      "POST",
      `/v1/admin/merchants/${merchant.publicId}/verification`,
      {
        origin: TEST_ORIGIN,
        headers: staffCookie(opsToken),
        body: { decision: "approved", note: REASON },
      },
    );
    expect(opsVerify.status).toBe(403);
  });

  it("refuses a merchant API key on a write action", async () => {
    const merchant = await freshMerchant();
    const key = (
      await issueApiKey(database.collect, {
        businessId: merchant.id,
        environment: "sandbox",
        keyType: "secret",
        label: "escalate",
        scopes: ["payments:read"],
        pepper: TEST_PEPPER,
      })
    ).secret;

    // A merchant must not be able to un-suspend itself, which is what this would be.
    const response = await app.send(
      "POST",
      `/v1/admin/merchants/${merchant.publicId}/suspend`,
      { apiKey: key, body: { reason: REASON } },
    );
    expect(response.status).toBe(403);
  });

  it("refuses a cookie-authenticated write with no Origin", async () => {
    const merchant = await freshMerchant();
    const response = await app.send(
      "POST",
      `/v1/admin/merchants/${merchant.publicId}/suspend`,
      { headers: staffCookie(opsToken), body: { reason: REASON } },
    );
    expect(response.status).toBe(403);
  });

  it("requires a substantive reason on every action", async () => {
    // Not decoration. The reason lands in the audit trail and on the merchant record,
    // and "x" would make both useless.
    const merchant = await freshMerchant();
    const response = await app.send(
      "POST",
      `/v1/admin/merchants/${merchant.publicId}/suspend`,
      { origin: TEST_ORIGIN, headers: staffCookie(opsToken), body: { reason: "x" } },
    );
    expect(response.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Merchant lifecycle
// ---------------------------------------------------------------------------

describe("suspending a merchant", () => {
  it("clears live access and ends every dashboard session", async () => {
    const merchant = await freshMerchant();

    // Give the merchant a live session, so the revocation has something to revoke.
    await database.collect.withService(async ({ tx }) => {
      await tx.execute(sql`
        INSERT INTO collect.business_sessions
          (public_id, business_id, business_user_id, token_hash, mfa_satisfied,
           expires_at, absolute_expires_at)
        SELECT ${`ses_action_${sequence}`}, ${merchant.id}, u.id, ${`hash_${sequence}`}, true,
               now() + interval '1 hour', now() + interval '8 hours'
          FROM collect.business_users u WHERE u.business_id = ${merchant.id} LIMIT 1
      `);
    });

    const response = await app.send(
      "POST",
      `/v1/admin/merchants/${merchant.publicId}/suspend`,
      { origin: TEST_ORIGIN, headers: staffCookie(opsToken), body: { reason: REASON } },
    );
    expect(response.status, JSON.stringify(response.body)).toBe(200);

    const body = app.json(response);
    expect(body.changed).toBe(true);

    const state = (body.merchant as Record<string, unknown>);
    expect(state.onboardingState).toBe("suspended");

    /*
     * live_enabled MUST be false. Two reasons, and the first is structural: the
     * `live_requires_approval` CHECK forbids a suspended merchant from holding live
     * access, so a suspension that did not clear it would be rejected by the database.
     * The second is that a suspension leaving production working is cosmetic.
     */
    expect(state.liveEnabled).toBe(false);
    expect(body.sessionsRevoked as number).toBeGreaterThan(0);

    const rows = await database.query<{ live_enabled: boolean; onboarding_state: string }>(
      "SELECT live_enabled, onboarding_state::text AS onboarding_state FROM collect.businesses WHERE id = $1",
      [merchant.id],
    );
    expect(rows[0]!.live_enabled).toBe(false);
    expect(rows[0]!.onboarding_state).toBe("suspended");

    const sessions = await database.query<{ n: string }>(
      "SELECT count(*) AS n FROM collect.business_sessions WHERE business_id = $1 AND revoked_at IS NULL",
      [merchant.id],
    );
    expect(Number(sessions[0]!.n)).toBe(0);
  });

  it("is idempotent — a second suspend changes nothing and keeps the first reason", async () => {
    const merchant = await freshMerchant();

    const first = await app.send("POST", `/v1/admin/merchants/${merchant.publicId}/suspend`, {
      origin: TEST_ORIGIN,
      headers: staffCookie(opsToken),
      body: { reason: "First reason: confirmed chargeback fraud on ticket OPS-1." },
    });
    expect(app.json(first).changed).toBe(true);

    const second = await app.send("POST", `/v1/admin/merchants/${merchant.publicId}/suspend`, {
      origin: TEST_ORIGIN,
      headers: staffCookie(opsToken),
      body: { reason: "Second reason: something completely different and later." },
    });
    expect(second.status).toBe(200);
    expect(app.json(second).changed).toBe(false);

    // The original reason stands. Overwriting it would destroy the record of why the
    // merchant was actually suspended.
    const rows = await database.query<{ suspended_reason: string }>(
      "SELECT suspended_reason FROM collect.businesses WHERE id = $1",
      [merchant.id],
    );
    expect(rows[0]!.suspended_reason).toContain("First reason");
  });

  it("writes an audit entry naming the staff member", async () => {
    const merchant = await freshMerchant();
    await app.send("POST", `/v1/admin/merchants/${merchant.publicId}/suspend`, {
      origin: TEST_ORIGIN,
      headers: staffCookie(opsToken),
      body: { reason: REASON },
    });
    // Audit writes are fire-and-forget on the background queue.
    await app.drain();

    const rows = await database.query<{
      action: string;
      actor_type: string;
      actor_id: string;
      after: Record<string, unknown>;
    }>(
      `SELECT action, actor_type::text AS actor_type, actor_id, after
         FROM collect.audit_logs
        WHERE business_id = $1 AND action = 'business.suspended'
        ORDER BY id DESC LIMIT 1`,
      [merchant.id],
    );

    expect(rows.length).toBe(1);
    expect(rows[0]!.actor_type).toBe("platform_staff");
    expect(rows[0]!.actor_id).toContain("platform_staff:");
    expect(rows[0]!.after.reason).toBe(REASON);
  });
});

describe("restoring a merchant", () => {
  it("lifts the suspension but does NOT restore live access", async () => {
    const merchant = await freshMerchant();
    await app.send("POST", `/v1/admin/merchants/${merchant.publicId}/suspend`, {
      origin: TEST_ORIGIN,
      headers: staffCookie(opsToken),
      body: { reason: REASON },
    });

    const response = await app.send("POST", `/v1/admin/merchants/${merchant.publicId}/restore`, {
      origin: TEST_ORIGIN,
      headers: staffCookie(opsToken),
      body: { reason: REASON },
    });
    expect(response.status).toBe(200);

    const state = app.json(response).merchant as Record<string, unknown>;
    expect(state.onboardingState).toBe("approved");

    /*
     * Lifting a suspension and re-opening production are two decisions. Bundling them
     * would mean an operator letting a merchant back into the dashboard silently
     * reopened real money collection.
     */
    expect(state.liveEnabled).toBe(false);
  });

  it("refuses to restore a merchant that is not suspended", async () => {
    const merchant = await freshMerchant();
    const response = await app.send("POST", `/v1/admin/merchants/${merchant.publicId}/restore`, {
      origin: TEST_ORIGIN,
      headers: staffCookie(opsToken),
      body: { reason: REASON },
    });
    expect(response.status).toBe(409);
  });
});

describe("enabling live access", () => {
  it("refuses a merchant that is not approved", async () => {
    sequence += 1;
    const id = await seedBusiness(database, {
      legalName: `Unapproved ${sequence} Ltd`,
      onboardingState: "under_review",
    });
    const rows = await database.query<{ public_id: string }>(
      "SELECT public_id FROM collect.businesses WHERE id = $1",
      [id],
    );

    const response = await app.send(
      "POST",
      `/v1/admin/merchants/${rows[0]!.public_id}/enable_live`,
      { origin: TEST_ORIGIN, headers: staffCookie(opsToken), body: { reason: REASON } },
    );
    expect(response.status).toBe(409);

    // And the database would have refused it anyway — `live_requires_approval`.
    const after = await database.query<{ live_enabled: boolean }>(
      "SELECT live_enabled FROM collect.businesses WHERE id = $1",
      [id],
    );
    expect(after[0]!.live_enabled).toBe(false);
  });

  it("enables live access for an approved merchant", async () => {
    const merchant = await freshMerchant();
    // Suspend then restore, so it is approved with live off.
    await app.send("POST", `/v1/admin/merchants/${merchant.publicId}/suspend`, {
      origin: TEST_ORIGIN,
      headers: staffCookie(opsToken),
      body: { reason: REASON },
    });
    await app.send("POST", `/v1/admin/merchants/${merchant.publicId}/restore`, {
      origin: TEST_ORIGIN,
      headers: staffCookie(opsToken),
      body: { reason: REASON },
    });

    const response = await app.send(
      "POST",
      `/v1/admin/merchants/${merchant.publicId}/enable_live`,
      { origin: TEST_ORIGIN, headers: staffCookie(opsToken), body: { reason: REASON } },
    );
    expect(response.status).toBe(200);
    expect((app.json(response).merchant as Record<string, unknown>).liveEnabled).toBe(true);
  });
});

describe("verification review", () => {
  it("cannot be used to lift a suspension", async () => {
    /*
     * A PRIVILEGE-ESCALATION PATH THROUGH A LEGITIMATE ACTION.
     *
     * Compliance holds `admin:merchants:verify` but not `admin:merchants:write`. If a
     * verification review could move `suspended` → `approved`, compliance would be able
     * to un-suspend a merchant without holding the permission for it.
     */
    const merchant = await freshMerchant();
    await app.send("POST", `/v1/admin/merchants/${merchant.publicId}/suspend`, {
      origin: TEST_ORIGIN,
      headers: staffCookie(opsToken),
      body: { reason: REASON },
    });

    const response = await app.send(
      "POST",
      `/v1/admin/merchants/${merchant.publicId}/verification`,
      {
        origin: TEST_ORIGIN,
        headers: staffCookie(complianceToken),
        body: { decision: "approved", note: REASON },
      },
    );
    expect(response.status).toBe(409);

    const rows = await database.query<{ onboarding_state: string }>(
      "SELECT onboarding_state::text AS onboarding_state FROM collect.businesses WHERE id = $1",
      [merchant.id],
    );
    expect(rows[0]!.onboarding_state).toBe("suspended");
  });

  it("records a rejection with its note", async () => {
    sequence += 1;
    const id = await seedBusiness(database, {
      legalName: `Review ${sequence} Ltd`,
      onboardingState: "under_review",
    });
    const rows = await database.query<{ public_id: string }>(
      "SELECT public_id FROM collect.businesses WHERE id = $1",
      [id],
    );

    const response = await app.send(
      "POST",
      `/v1/admin/merchants/${rows[0]!.public_id}/verification`,
      {
        origin: TEST_ORIGIN,
        headers: staffCookie(complianceToken),
        body: { decision: "rejected", note: "CAC certificate is illegible; please re-upload." },
      },
    );
    expect(response.status).toBe(200);
    expect((app.json(response).merchant as Record<string, unknown>).onboardingState).toBe("rejected");
  });
});

// ---------------------------------------------------------------------------
// Currency and capability
// ---------------------------------------------------------------------------

describe("currency enablement is verified against provider capability", () => {
  it("refuses to enable a currency with no confirmed capability", async () => {
    /*
     * THE CENTRAL REQUIREMENT OF THIS AREA: an admin must not be able to enable a
     * currency merely because a toggle exists. `provider_capabilities` is seeded empty,
     * so today there is no evidence for any currency and USD must be refused.
     */
    const response = await app.send("POST", "/v1/admin/config/currencies/USD", {
      origin: TEST_ORIGIN,
      headers: staffCookie(superToken),
      body: { enabled: true, reason: REASON },
    });

    expect(response.status).toBe(501);
    const error = app.json(response).error as Record<string, unknown>;
    expect(error.code).toBe("not_implemented");
    expect((error.details as Record<string, unknown>).blocked).toBe("FLW-METHODS");

    const rows = await database.query<{ enabled: boolean }>(
      "SELECT enabled FROM collect.currency_config WHERE currency = 'USD'",
    );
    expect(rows[0]!.enabled).toBe(false);
  });

  it("keeps NGN enabled and the others disabled by default", async () => {
    const rows = await database.query<{ currency: string; enabled: boolean }>(
      "SELECT currency, enabled FROM collect.currency_config ORDER BY currency",
    );
    const byCurrency = Object.fromEntries(rows.map((r) => [r.currency.trim(), r.enabled]));

    expect(byCurrency.NGN).toBe(true);
    expect(byCurrency.USD).toBe(false);
    expect(byCurrency.EUR).toBe(false);
    expect(byCurrency.GBP).toBe(false);
  });

  it("refuses to enable a capability the adapter cannot execute", async () => {
    /*
     * The second gate. Even with a provider confirmation in hand, a capability the code
     * has no path for must not be enabled — every attempt would 501 from a screen that
     * said it was on. The Flutterwave adapter collects by virtual account, not by card.
     */
    const response = await app.send("POST", "/v1/admin/config/capabilities", {
      origin: TEST_ORIGIN,
      headers: staffCookie(superToken),
      body: {
        currency: "NGN",
        paymentMethod: "card",
        enabled: true,
        confirmedSource: "Flutterwave support ticket 12345",
        reason: REASON,
      },
    });

    expect(response.status).toBe(501);
    expect(JSON.stringify(app.json(response))).toContain("no collection path");
  });

  it("requires provenance when enabling a capability", async () => {
    // A capability with no recorded source is indistinguishable from a guess later.
    const response = await app.send("POST", "/v1/admin/config/capabilities", {
      origin: TEST_ORIGIN,
      headers: staffCookie(superToken),
      body: {
        currency: "NGN",
        paymentMethod: "bank_transfer",
        enabled: true,
        reason: REASON,
      },
    });
    expect(response.status).toBe(400);
    expect(JSON.stringify(app.json(response))).toContain("confirmedSource");
  });

  it("enables a capability the adapter does support, and records its source", async () => {
    const response = await app.send("POST", "/v1/admin/config/capabilities", {
      origin: TEST_ORIGIN,
      headers: staffCookie(superToken),
      body: {
        currency: "NGN",
        paymentMethod: "bank_transfer",
        enabled: true,
        confirmedSource: "Flutterwave account manager email 2026-08-18",
        reason: REASON,
      },
    });
    expect(response.status, JSON.stringify(response.body)).toBe(200);

    const rows = await database.query<{ enabled: boolean; confirmed_source: string; confirmed_at: string }>(
      `SELECT enabled, confirmed_source, confirmed_at FROM collect.provider_capabilities
        WHERE currency = 'NGN' AND payment_method_code = 'bank_transfer'`,
    );
    expect(rows[0]!.enabled).toBe(true);
    expect(rows[0]!.confirmed_source).toContain("account manager");
    expect(rows[0]!.confirmed_at).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// Exception resolution
// ---------------------------------------------------------------------------

describe("resolving a discrepancy never alters a financial figure", () => {
  async function seedDiscrepancy(businessId: number): Promise<string> {
    sequence += 1;
    const publicId = `disc_${sequence}_${Date.now().toString(36)}`;
    await database.collect.withService(async ({ tx }) => {
      await tx.execute(sql`
        INSERT INTO collect.payment_discrepancies
          (public_id, business_id, environment, provider, kind,
           expected_amount_minor, actual_amount_minor, currency, detail, state)
        VALUES (${publicId}, ${businessId}, 'sandbox', 'flutterwave', 'underpaid',
                500000, 450000, 'NGN', 'Payer transferred less than quoted.', 'open')
      `);
    });
    return publicId;
  }

  it("records the resolution and leaves both amounts untouched", async () => {
    const merchant = await freshMerchant();
    const discrepancyId = await seedDiscrepancy(merchant.id);

    const response = await app.send(
      "POST",
      `/v1/admin/reconciliation/discrepancies/${discrepancyId}/resolve`,
      {
        origin: TEST_ORIGIN,
        headers: staffCookie(opsToken),
        body: { state: "written_off", note: "Payer abandoned; amount below recovery threshold." },
      },
    );
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(app.json(response).changed).toBe(true);

    const rows = await database.query<{
      state: string;
      expected_amount_minor: string;
      actual_amount_minor: string;
      resolved_by: string;
      resolution_note: string;
    }>(
      `SELECT state::text AS state, expected_amount_minor, actual_amount_minor,
              resolved_by, resolution_note
         FROM collect.payment_discrepancies WHERE public_id = $1`,
      [discrepancyId],
    );

    expect(rows[0]!.state).toBe("written_off");
    expect(rows[0]!.resolved_by).toContain("platform_staff:");

    /*
     * THE ASSERTION THIS DESCRIBE EXISTS FOR.
     *
     * The amounts are the evidence of what disagreed. A resolution that edited them
     * would destroy the only record of the discrepancy while appearing to fix it, which
     * is exactly what "do not alter financial records to make them match" prohibits.
     */
    expect(Number(rows[0]!.expected_amount_minor)).toBe(500000);
    expect(Number(rows[0]!.actual_amount_minor)).toBe(450000);
  });

  it("is idempotent and keeps the first resolution", async () => {
    const merchant = await freshMerchant();
    const discrepancyId = await seedDiscrepancy(merchant.id);

    await app.send(`POST`, `/v1/admin/reconciliation/discrepancies/${discrepancyId}/resolve`, {
      origin: TEST_ORIGIN,
      headers: staffCookie(opsToken),
      body: { state: "resolved", note: "First conclusion after investigation." },
    });

    const second = await app.send(
      "POST",
      `/v1/admin/reconciliation/discrepancies/${discrepancyId}/resolve`,
      {
        origin: TEST_ORIGIN,
        headers: staffCookie(opsToken),
        body: { state: "written_off", note: "A different conclusion entirely." },
      },
    );
    expect(second.status).toBe(200);
    expect(app.json(second).changed).toBe(false);

    const rows = await database.query<{ state: string; resolution_note: string }>(
      "SELECT state::text AS state, resolution_note FROM collect.payment_discrepancies WHERE public_id = $1",
      [discrepancyId],
    );
    expect(rows[0]!.state).toBe("resolved");
    expect(rows[0]!.resolution_note).toContain("First conclusion");
  });

  it("requires a note, because the database refuses a resolution without one", async () => {
    const merchant = await freshMerchant();
    const discrepancyId = await seedDiscrepancy(merchant.id);

    const response = await app.send(
      "POST",
      `/v1/admin/reconciliation/discrepancies/${discrepancyId}/resolve`,
      { origin: TEST_ORIGIN, headers: staffCookie(opsToken), body: { state: "resolved" } },
    );
    expect(response.status).toBe(400);
  });

  it("cannot reopen a resolved discrepancy", async () => {
    // `open` is absent from the accepted states. Reopening is not a supported action,
    // and offering it would invite an operator to erase a colleague's conclusion.
    const merchant = await freshMerchant();
    const discrepancyId = await seedDiscrepancy(merchant.id);

    const response = await app.send(
      "POST",
      `/v1/admin/reconciliation/discrepancies/${discrepancyId}/resolve`,
      { origin: TEST_ORIGIN, headers: staffCookie(opsToken), body: { state: "open", note: REASON } },
    );
    expect(response.status).toBe(400);
  });

  it("404s for a discrepancy that does not exist", async () => {
    const response = await app.send(
      "POST",
      "/v1/admin/reconciliation/discrepancies/disc_nope/resolve",
      { origin: TEST_ORIGIN, headers: staffCookie(opsToken), body: { state: "resolved", note: REASON } },
    );
    expect(response.status).toBe(404);
  });
});

describe("resolving an unattributed inflow", () => {
  async function seedInflow(): Promise<string> {
    sequence += 1;
    const publicId = `uai_${sequence}_${Date.now().toString(36)}`;
    await database.collect.withService(async ({ tx }) => {
      await tx.execute(sql`
        INSERT INTO collect.unattributed_inflows
          (public_id, environment, provider, provider_transaction_id, amount_minor,
           currency, reason, state, payload)
        VALUES (${publicId}, 'sandbox', 'flutterwave', ${`flw_uai_${sequence}`}, 250000,
                'NGN', 'No payment matched the destination account.', 'open', '{}'::jsonb)
      `);
    });
    return publicId;
  }

  it("records an attribution without crediting anybody", async () => {
    const merchant = await freshMerchant();
    const inflowId = await seedInflow();

    const response = await app.send(
      "POST",
      `/v1/admin/reconciliation/unattributed/${inflowId}/resolve`,
      {
        origin: TEST_ORIGIN,
        headers: staffCookie(opsToken),
        body: {
          state: "resolved",
          note: "Traced to this merchant's static account; payer used a stale reference.",
          merchantId: merchant.publicId,
        },
      },
    );
    expect(response.status, JSON.stringify(response.body)).toBe(200);

    const rows = await database.query<{ state: string; resolved_business_id: number }>(
      `SELECT state::text AS state, resolved_business_id
         FROM collect.unattributed_inflows WHERE public_id = $1`,
      [inflowId],
    );
    expect(rows[0]!.state).toBe("resolved");
    expect(Number(rows[0]!.resolved_business_id)).toBe(merchant.id);

    /*
     * Attribution is not a credit. No ledger entry may have appeared for this merchant,
     * because crediting requires a verified provider transaction and a posting — which
     * this action deliberately cannot perform.
     */
    const ledger = await database.query<{ n: string }>(
      "SELECT count(*) AS n FROM collect.ledger_entries WHERE business_id = $1",
      [merchant.id],
    );
    expect(Number(ledger[0]!.n)).toBe(0);
  });

  it("refuses an unknown merchant rather than dropping the attribution", async () => {
    const inflowId = await seedInflow();
    const response = await app.send(
      "POST",
      `/v1/admin/reconciliation/unattributed/${inflowId}/resolve`,
      {
        origin: TEST_ORIGIN,
        headers: staffCookie(opsToken),
        body: { state: "resolved", note: REASON, merchantId: "biz_does_not_exist" },
      },
    );
    expect(response.status).toBe(404);

    // Still open: a partial resolution that silently lost the operator's conclusion
    // would be worse than refusing.
    const rows = await database.query<{ state: string }>(
      "SELECT state::text AS state FROM collect.unattributed_inflows WHERE public_id = $1",
      [inflowId],
    );
    expect(rows[0]!.state).toBe("open");
  });
});


// ---------------------------------------------------------------------------
// Webhook retry
// ---------------------------------------------------------------------------

describe("retrying a webhook delivery", () => {
  /** An active endpoint, an event, and one exhausted attempt against it. */
  async function seedFailedDelivery(businessId: number): Promise<{
    eventId: string;
    endpointId: string;
    eventRowId: number;
    endpointRowId: number;
  }> {
    sequence += 1;
    const eventId = `evt_retry_${sequence}_${Date.now().toString(36)}`;
    const endpointId = `whe_retry_${sequence}_${Date.now().toString(36)}`;

    return database.collect.withService(async ({ tx }) => {
      const endpoint = (
        await tx.execute(sql`
          INSERT INTO collect.webhook_endpoints
            (public_id, business_id, environment, url, signing_secret_enc, secret_last4,
             enabled_events, is_active)
          VALUES (${endpointId}, ${businessId}, 'sandbox',
                  ${`https://merchant-${sequence}.example/hooks`},
                  ${Buffer.from("not-a-real-secret")}, 'abcd', ARRAY['*'], true)
          RETURNING id
        `)
      ) as unknown as { rows: { id: number }[] };

      const event = (
        await tx.execute(sql`
          INSERT INTO collect.webhook_events
            (public_id, business_id, environment, event_type, payload)
          VALUES (${eventId}, ${businessId}, 'sandbox', 'payment.succeeded',
                  ${JSON.stringify({ id: eventId, type: "payment.succeeded" })}::jsonb)
          RETURNING id
        `)
      ) as unknown as { rows: { id: number }[] };

      await tx.execute(sql`
        INSERT INTO collect.webhook_deliveries
          (business_id, environment, webhook_event_id, webhook_endpoint_id, attempt_no,
           status, response_status, error)
        VALUES (${businessId}, 'sandbox', ${event.rows[0]!.id}, ${endpoint.rows[0]!.id}, 6,
                'exhausted', 500, 'merchant endpoint returned 500')
      `);

      return {
        eventId,
        endpointId,
        eventRowId: event.rows[0]!.id,
        endpointRowId: endpoint.rows[0]!.id,
      };
    });
  }

  it("queues a new attempt without touching the event payload", async () => {
    const merchant = await freshMerchant();
    const seeded = await seedFailedDelivery(merchant.id);

    const before = await database.query<{ payload: Record<string, unknown> }>(
      "SELECT payload FROM collect.webhook_events WHERE public_id = $1",
      [seeded.eventId],
    );

    const response = await app.send("POST", `/v1/admin/webhooks/events/${seeded.eventId}/retry`, {
      origin: TEST_ORIGIN,
      headers: staffCookie(opsToken),
      body: { endpointId: seeded.endpointId },
    });
    expect(response.status, JSON.stringify(response.body)).toBe(200);

    const body = app.json(response);
    expect(body.changed).toBe(true);
    // Derived from the highest existing attempt (6), not from the row being retried.
    expect(body.attemptNo).toBe(7);

    const attempts = await database.query<{ attempt_no: number; status: string }>(
      `SELECT attempt_no, status::text AS status FROM collect.webhook_deliveries
        WHERE webhook_event_id = $1 ORDER BY attempt_no`,
      [seeded.eventRowId],
    );
    expect(attempts.length).toBe(2);
    expect(attempts[1]!.status).toBe("pending");

    /*
     * THE PAYLOAD IS IDENTICAL. `webhook_events` is append-only by database trigger, so
     * a retry cannot change what the merchant is told — which is what makes it
     * impossible for a retry to produce a different financial claim.
     */
    const after = await database.query<{ payload: Record<string, unknown> }>(
      "SELECT payload FROM collect.webhook_events WHERE public_id = $1",
      [seeded.eventId],
    );
    expect(after[0]!.payload).toEqual(before[0]!.payload);
  });

  it("is idempotent — a second retry does not queue a second attempt", async () => {
    /*
     * Two pending rows for the same (event, endpoint) would be delivered twice. This is
     * the property the requirement asks for: "retries must be idempotent".
     */
    const merchant = await freshMerchant();
    const seeded = await seedFailedDelivery(merchant.id);

    const first = await app.send("POST", `/v1/admin/webhooks/events/${seeded.eventId}/retry`, {
      origin: TEST_ORIGIN,
      headers: staffCookie(opsToken),
      body: { endpointId: seeded.endpointId },
    });
    expect(app.json(first).changed).toBe(true);

    const second = await app.send("POST", `/v1/admin/webhooks/events/${seeded.eventId}/retry`, {
      origin: TEST_ORIGIN,
      headers: staffCookie(opsToken),
      body: { endpointId: seeded.endpointId },
    });
    expect(second.status).toBe(200);
    expect(app.json(second).changed).toBe(false);

    const pending = await database.query<{ n: string }>(
      `SELECT count(*) AS n FROM collect.webhook_deliveries
        WHERE webhook_event_id = $1 AND status = 'pending'`,
      [seeded.eventRowId],
    );
    expect(Number(pending[0]!.n)).toBe(1);
  });

  it("refuses to deliver one merchant's event to another merchant's endpoint", async () => {
    /*
     * THE CROSS-MERCHANT LEAK THIS ACTION WOULD OTHERWISE CREATE.
     *
     * The event and the endpoint are addressed independently, so without an explicit
     * check an operator could pair any event with any endpoint and have one merchant's
     * payment notification — amount, reference, customer — delivered to a competitor's
     * URL. The relationship has to be asserted, not assumed from the join.
     */
    const victim = await freshMerchant();
    const attacker = await freshMerchant();

    const victimEvent = await seedFailedDelivery(victim.id);
    const attackerEndpoint = await seedFailedDelivery(attacker.id);

    const response = await app.send("POST", `/v1/admin/webhooks/events/${victimEvent.eventId}/retry`, {
      origin: TEST_ORIGIN,
      headers: staffCookie(opsToken),
      body: { endpointId: attackerEndpoint.endpointId },
    });

    expect(response.status).toBe(400);
    expect(JSON.stringify(app.json(response))).toContain("different merchant");

    // Nothing was queued against the attacker's endpoint.
    const queued = await database.query<{ n: string }>(
      `SELECT count(*) AS n FROM collect.webhook_deliveries
        WHERE webhook_endpoint_id = $1 AND status = 'pending'`,
      [attackerEndpoint.endpointRowId],
    );
    expect(Number(queued[0]!.n)).toBe(0);
  });

  it("refuses a disabled endpoint rather than silently re-enabling it", async () => {
    /*
     * The dispatcher retires pending rows for an inactive endpoint, so a retry would be
     * queued and immediately discarded — the operator would see "queued" and nothing
     * would arrive. Re-enabling the endpoint to make it work would undo a protection
     * that fired after 15 consecutive failures.
     */
    const merchant = await freshMerchant();
    const seeded = await seedFailedDelivery(merchant.id);

    await database.collect.withService(async ({ tx }) => {
      await tx.execute(sql`
        UPDATE collect.webhook_endpoints
           SET is_active = false, disabled_at = now(), disabled_reason = 'too many failures'
         WHERE id = ${seeded.endpointRowId}
      `);
    });

    const response = await app.send("POST", `/v1/admin/webhooks/events/${seeded.eventId}/retry`, {
      origin: TEST_ORIGIN,
      headers: staffCookie(opsToken),
      body: { endpointId: seeded.endpointId },
    });
    expect(response.status).toBe(409);

    const stillDisabled = await database.query<{ is_active: boolean }>(
      "SELECT is_active FROM collect.webhook_endpoints WHERE id = $1",
      [seeded.endpointRowId],
    );
    expect(stillDisabled[0]!.is_active).toBe(false);
  });

  it("refuses support, and allows technical", async () => {
    const merchant = await freshMerchant();
    const seeded = await seedFailedDelivery(merchant.id);

    const denied = await app.send("POST", `/v1/admin/webhooks/events/${seeded.eventId}/retry`, {
      origin: TEST_ORIGIN,
      headers: staffCookie(supportToken),
      body: { endpointId: seeded.endpointId },
    });
    expect(denied.status).toBe(403);

    // `technical` holds admin:webhooks:retry — diagnosing and re-driving a failed
    // delivery is exactly that role's job.
    const technicalToken = await signInStaff(
      app,
      await seedStaff(database, { role: "technical" }),
      { database, origin: TEST_ORIGIN },
    );
    const allowed = await app.send("POST", `/v1/admin/webhooks/events/${seeded.eventId}/retry`, {
      origin: TEST_ORIGIN,
      headers: staffCookie(technicalToken),
      body: { endpointId: seeded.endpointId },
    });
    expect(allowed.status).toBe(200);
  });

  it("audits the retry", async () => {
    const merchant = await freshMerchant();
    const seeded = await seedFailedDelivery(merchant.id);

    await app.send("POST", `/v1/admin/webhooks/events/${seeded.eventId}/retry`, {
      origin: TEST_ORIGIN,
      headers: staffCookie(opsToken),
      body: { endpointId: seeded.endpointId },
    });
    await app.drain();

    const rows = await database.query<{ action: string; target_id: string; actor_type: string }>(
      `SELECT action, target_id, actor_type::text AS actor_type FROM collect.audit_logs
        WHERE action = 'webhook.delivery_retried' AND target_id = $1 ORDER BY id DESC LIMIT 1`,
      [seeded.eventId],
    );
    expect(rows.length).toBe(1);
    expect(rows[0]!.actor_type).toBe("platform_staff");
  });
});
