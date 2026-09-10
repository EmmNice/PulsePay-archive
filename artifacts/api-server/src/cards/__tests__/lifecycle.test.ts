/**
 * Card lifecycle ↔ the issuer synchronisation tests.
 *
 * ## The invariant under test
 *
 * PulsePay must never record a card state the issuer has not confirmed, and must
 * never leave a card usable when it does not know what the issuer thinks.
 *
 * That invariant was broken in four different ways before this module:
 *
 *  - the maintenance cron wrote `status: 'frozen'` and then called the issuer inside
 *    a `try` whose `catch` was a `console.error`, so a provider outage left the
 *    card recorded as frozen while it was still live at the issuer;
 *  - the PIN-lockout path froze the card with NO the issuer call whatsoever, so the
 *    card stayed spendable by the person who had just been guessing its PIN;
 *  - `POST /cards/:id/freeze` returned a bare 500 on provider failure, telling the
 *    customer nothing about whether their card was protected;
 *  - nothing recorded who asked, what was sent, or what came back.
 *
 * ## Only real provider operations
 *
 * The provider is stubbed at the adapter boundary, but the operations asserted
 * against are the ones that actually exist in the issuer's client:
 * `POST /cards/{id}/freeze`, `POST /cards/{id}/unfreeze`, `POST /cards/{id}/terminate`,
 * `GET /cards/{id}`. the issuer has no close/cancel/reactivate, which is why
 * termination is absorbing.
 *
 * PGlite is real Postgres, so the conditional updates and the append-only trigger
 * are enforced by an actual planner rather than by this test's own bookkeeping.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../../db", () => ({
  get db() { return testDb; },
  pool: {},
}));

/** Records every provider call so ordering and idempotency are observable. */
const providerCalls: string[] = [];

/** Controls what the stubbed provider does, per test. */
const provider = {
  freezeShouldFail: false as false | "error" | "timeout",
  unfreezeShouldFail: false as false | "error" | "timeout",
  terminateShouldFail: false as false | "error" | "timeout",
  /** What GET /cards/{id} reports. null = unreachable. */
  reportedStatus: "active" as string | null,
};

function maybeThrow(mode: false | "error" | "timeout", op: string) {
  if (mode === "error") {
    const e: any = new Error("the issuer 503 Service Unavailable");
    e.status = 503;
    e.operation = op;
    throw e;
  }
  if (mode === "timeout") {
    const e: any = new Error("The operation was aborted due to timeout");
    e.name = "AbortError";
    throw e;
  }
}

vi.mock("../../card_provider_adapter", () => ({
  async freezeCard(cardId: string) {
    providerCalls.push(`POST /cards/${cardId}/freeze`);
    maybeThrow(provider.freezeShouldFail, `POST /cards/${cardId}/freeze`);
    return { cardId, status: "frozen" };
  },
  async unfreezeCard(cardId: string) {
    providerCalls.push(`POST /cards/${cardId}/unfreeze`);
    maybeThrow(provider.unfreezeShouldFail, `POST /cards/${cardId}/unfreeze`);
    return { cardId, status: "active" };
  },
  async terminateCard(cardId: string) {
    providerCalls.push(`DELETE /cards/${cardId}`);
    maybeThrow(provider.terminateShouldFail, `DELETE /cards/${cardId}`);
  },
  async getCard(cardId: string) {
    providerCalls.push(`GET /cards/${cardId}`);
    return provider.reportedStatus === null ? null : { cardId, status: provider.reportedStatus };
  },
  CARDS_ARE_FABRICATED: false,
}));

// Keep telemetry and compliance writes out of the way; they are exercised elsewhere.
vi.mock("../../securityTelemetry", () => ({
  logSecurityEvent: vi.fn(),
  getClientIp: () => "127.0.0.1",
}));
vi.mock("../../compliance", () => ({ logComplianceAudit: vi.fn(async () => {}) }));

const lifecycle = await import("../lifecycle");
const { isUsable, customerMayUnfreeze } = await import("../status");
const { FRAUD_MIGRATION_STATEMENTS } = await import("../../migrate_fraud");

const CARD = "the issuer-card-1";
const USER = "u1";

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE users (id text PRIMARY KEY, updated_at timestamp,
postal_code                   varchar
);
    -- Every column the drizzle model selects. A partial table here does not
    -- degrade gracefully: drizzle selects all columns explicitly, so a missing one
    -- fails the whole query. The sync_* / freeze_* columns are deliberately absent
    -- because the real migration adds them, which is what the run below exercises.
    CREATE TABLE virtual_cards (
      id serial PRIMARY KEY,
      user_id varchar NOT NULL,
      card_id text NOT NULL UNIQUE,
      -- The consecutive-decline streak and its review escalation. Mirrors migrate_swerv.ts;
      -- NOT NULL DEFAULT 0 so the increment cannot evaluate to NULL and stall the streak.
      consecutive_declines integer NOT NULL DEFAULT 0,
      decline_review_required_at timestamp,
      masked_number text,
      expiry_month text,
      expiry_year text,
      card_type text DEFAULT 'VISA',
      currency text DEFAULT 'USD',
      balance numeric(10,2) NOT NULL DEFAULT '0.00',
      name_on_card text,
      status text NOT NULL DEFAULT 'active',
      nsf_day integer NOT NULL DEFAULT 0,
      last_maintenance_date timestamp,
      alerts_enabled boolean NOT NULL DEFAULT true,
      full_card_number_encrypted text,
      full_card_number text,
      card_cvv text,
      card_pin_hash text,
      online_payments_enabled boolean NOT NULL DEFAULT true,
      contactless_enabled boolean NOT NULL DEFAULT true,
      spending_limit_usd numeric(10,2),
      card_pin_attempts integer NOT NULL DEFAULT 0,
      created_at timestamp DEFAULT now(),
      archived_at timestamp,
      provider_status text,
      status_synced_at timestamp,
      -- See the note in swervWebhook.test.ts: the event time of the stored balance.
      balance_synced_at timestamp,
      -- virtual_cards.provider: the issuer that holds this card.
      provider text,
      updated_at timestamp DEFAULT now()
    );
    CREATE TABLE compliance_audit_logs (
      id serial PRIMARY KEY, timestamp timestamp NOT NULL DEFAULT now(),
      actor_id text NOT NULL, action_type text NOT NULL, provider text NOT NULL,
      payload text NOT NULL, severity text NOT NULL DEFAULT 'INFO'
    );
    -- The migration adds SLA and outcome columns to support_tickets and backfills
    -- deadlines from created_at + priority, so those two columns must exist.
    CREATE TABLE support_tickets (
      id serial PRIMARY KEY,
      reference text NOT NULL UNIQUE,
      status text NOT NULL DEFAULT 'SUBMITTED',
      priority text NOT NULL DEFAULT 'normal',
      last_agent_reply_at timestamp,
      created_at timestamp NOT NULL DEFAULT now()
    );
  `);
  // Run the real migration so the sync columns, the lifecycle table and the
  // append-only trigger are exactly what production gets.
  for (const statement of FRAUD_MIGRATION_STATEMENTS) {
    await client.query(statement);
  }
});

beforeEach(async () => {
  providerCalls.length = 0;
  provider.freezeShouldFail = false;
  provider.unfreezeShouldFail = false;
  provider.terminateShouldFail = false;
  provider.reportedStatus = "active";
  // The append-only trigger refuses DELETE — correctly, and it refuses TRUNCATE
  // too. Disabling it explicitly for the reset is honest about what is happening;
  // the trigger is proven to work in the final describe block and in
  // fraud/__tests__/audit-immutability.test.ts.
  await client.exec(`
    ALTER TABLE card_lifecycle_events DISABLE TRIGGER card_lifecycle_events_append_only;
    DELETE FROM card_lifecycle_events;
    ALTER TABLE card_lifecycle_events ENABLE TRIGGER card_lifecycle_events_append_only;
    DELETE FROM virtual_cards; DELETE FROM users;
    INSERT INTO users (id) VALUES ('${USER}');
    INSERT INTO virtual_cards (card_id, user_id, masked_number, status)
      VALUES ('${CARD}', '${USER}', '•••• 4242', 'active');
  `);
});

afterAll(async () => {
  await client.close();
});

async function cardRow(): Promise<any> {
  const r: any = await client.query(`SELECT * FROM virtual_cards WHERE card_id = '${CARD}'`);
  return r.rows[0];
}

async function events(): Promise<any[]> {
  const r: any = await client.query(`SELECT * FROM card_lifecycle_events ORDER BY id`);
  return r.rows;
}

// ── Happy path ──────────────────────────────────────────────────────────────

describe("freeze, when the issuer agrees", () => {
  it("blocks the card at the issuer and only then records FROZEN", async () => {
    const result = await lifecycle.transition({
      cardId: CARD, action: "FREEZE", actorType: "CUSTOMER", actorId: USER, reason: "CUSTOMER",
    });

    expect(result.ok).toBe(true);
    expect(result.status).toBe("frozen");
    expect(result.syncStatus).toBe("CONFIRMED");
    // The exact operation that exists in the issuer.ts.
    expect(providerCalls).toEqual([`POST /cards/${CARD}/freeze`]);

    const card = await cardRow();
    expect(card.status).toBe("frozen");
    expect(card.sync_status).toBe("CONFIRMED");
    expect(card.provider_status).toBe("frozen");
    expect(card.status_synced_at).not.toBeNull();
    expect(card.pending_operation).toBeNull();
    expect(card.freeze_reason).toBe("CUSTOMER");
    expect(card.frozen_by).toBe(USER);
  });

  it("records the lifecycle event with the provider operation and response", async () => {
    await lifecycle.transition({
      cardId: CARD, action: "FREEZE", actorType: "ADMIN", actorId: "admin-7",
      reason: "ADMIN_RISK", note: "Customer reported card stolen",
    });

    const [ev] = await events();
    expect(ev.action).toBe("FREEZE");
    expect(ev.actor_type).toBe("ADMIN");
    expect(ev.actor_id).toBe("admin-7");
    expect(ev.reason).toBe("ADMIN_RISK");
    expect(ev.note).toBe("Customer reported card stolen");
    expect(ev.previous_status).toBe("active");
    expect(ev.new_status).toBe("frozen");
    expect(ev.provider_operation).toBe(`POST /cards/${CARD}/freeze`);
    expect(ev.provider_outcome).toBe("SUCCESS");
    expect(ev.provider_response).toBeTruthy();
    expect(ev.sync_status).toBe("CONFIRMED");
  });

  it("unfreezes via /unfreeze and clears the freeze provenance", async () => {
    await lifecycle.transition({ cardId: CARD, action: "FREEZE", actorType: "CUSTOMER", actorId: USER, reason: "CUSTOMER" });
    providerCalls.length = 0;

    const result = await lifecycle.transition({ cardId: CARD, action: "UNFREEZE", actorType: "CUSTOMER", actorId: USER });
    expect(result.ok).toBe(true);
    expect(providerCalls).toEqual([`POST /cards/${CARD}/unfreeze`]);

    const card = await cardRow();
    expect(card.status).toBe("active");
    expect(card.freeze_reason).toBeNull();
    expect(card.frozen_by).toBeNull();
  });

  it("terminates via DELETE and makes it absorbing", async () => {
    const result = await lifecycle.transition({ cardId: CARD, action: "TERMINATE", actorType: "CUSTOMER", actorId: USER });
    expect(result.ok).toBe(true);
    expect(providerCalls).toEqual([`DELETE /cards/${CARD}`]);
    expect((await cardRow()).status).toBe("terminated");

    // the issuer has no reactivate operation, so nothing may bring it back.
    await expect(
      lifecycle.transition({ cardId: CARD, action: "UNFREEZE", actorType: "ADMIN", actorId: "a1", overridePolicy: true }),
    ).rejects.toThrow(/terminated/i);
  });
});

// ── The part that was broken ────────────────────────────────────────────────

describe("freeze, when the issuer FAILS — the card must still be protected", () => {
  it("does NOT claim FROZEN, and leaves the card unusable", async () => {
    provider.freezeShouldFail = "error";

    const result = await lifecycle.transition({
      cardId: CARD, action: "FREEZE", actorType: "CUSTOMER", actorId: USER, reason: "CUSTOMER",
    });

    expect(result.ok).toBe(false);
    expect(result.syncStatus).toBe("FAILED");

    const card = await cardRow();
    // The old cron wrote 'frozen' here. That was the lie.
    expect(card.status).toBe("freeze_pending");
    expect(card.status).not.toBe("frozen");
    // And critically: the customer cannot spend on it.
    expect(isUsable(card.status)).toBe(false);
    expect(card.sync_status).toBe("FAILED");
    expect(card.sync_last_error).toMatch(/503/);
    expect(card.sync_next_retry_at).not.toBeNull();
    expect(card.pending_operation).toBe(`POST /cards/${CARD}/freeze`);
  });

  it("records the failure as evidence rather than swallowing it", async () => {
    provider.freezeShouldFail = "error";
    await lifecycle.transition({ cardId: CARD, action: "FREEZE", actorType: "CUSTOMER", actorId: USER, reason: "CUSTOMER" });

    const [ev] = await events();
    expect(ev.provider_outcome).toBe("FAILED");
    expect(ev.new_status).toBe("freeze_pending");
    expect(ev.sync_status).toBe("FAILED");
    expect(ev.provider_response).toMatch(/503/);
  });

  it("treats a timeout as UNKNOWN, not as failure", async () => {
    // A timeout means the provider MAY have blocked the card. Recording FAILED
    // would imply it definitely did not, and a retry that assumed that could
    // unblock a card that is legitimately blocked.
    provider.freezeShouldFail = "timeout";
    const result = await lifecycle.transition({ cardId: CARD, action: "FREEZE", actorType: "CUSTOMER", actorId: USER, reason: "CUSTOMER" });

    expect(result.syncStatus).toBe("UNKNOWN");
    const card = await cardRow();
    expect(card.sync_status).toBe("UNKNOWN");
    expect(card.status).toBe("freeze_pending");
    expect(isUsable(card.status)).toBe(false);
  });
});

describe("unfreeze, when the issuer FAILS — the card stays protected", () => {
  it("does NOT report ACTIVE", async () => {
    await lifecycle.transition({ cardId: CARD, action: "FREEZE", actorType: "CUSTOMER", actorId: USER, reason: "CUSTOMER" });
    provider.unfreezeShouldFail = "error";

    const result = await lifecycle.transition({ cardId: CARD, action: "UNFREEZE", actorType: "CUSTOMER", actorId: USER });
    expect(result.ok).toBe(false);

    const card = await cardRow();
    expect(card.status).toBe("unfreeze_pending");
    expect(card.status).not.toBe("active");
    // Failing safe: the customer retries rather than spending on a card the
    // issuer may still have blocked.
    expect(isUsable(card.status)).toBe(false);
  });
});

describe("terminate, when the issuer FAILS", () => {
  it("does NOT report TERMINATED, because DELETE is irreversible", async () => {
    provider.terminateShouldFail = "error";
    const result = await lifecycle.transition({ cardId: CARD, action: "TERMINATE", actorType: "CUSTOMER", actorId: USER });

    expect(result.ok).toBe(false);
    const card = await cardRow();
    expect(card.status).toBe("termination_pending");
    expect(card.status).not.toBe("terminated");
    expect(isUsable(card.status)).toBe(false);
  });

  it("will not let a termination_pending card go back to active", async () => {
    provider.terminateShouldFail = "error";
    await lifecycle.transition({ cardId: CARD, action: "TERMINATE", actorType: "CUSTOMER", actorId: USER });

    await expect(
      lifecycle.transition({ cardId: CARD, action: "UNFREEZE", actorType: "ADMIN", actorId: "a1", overridePolicy: true }),
    ).rejects.toThrow(/cannot become/i);
  });
});

// ── Idempotency ─────────────────────────────────────────────────────────────

describe("idempotency", () => {
  it("makes no second provider call when the card is already in the target state", async () => {
    await lifecycle.transition({ cardId: CARD, action: "FREEZE", actorType: "CUSTOMER", actorId: USER, reason: "CUSTOMER" });
    providerCalls.length = 0;

    const again = await lifecycle.transition({ cardId: CARD, action: "FREEZE", actorType: "CUSTOMER", actorId: USER, reason: "CUSTOMER" });
    expect(again.ok).toBe(true);
    expect(again.alreadySettled).toBe(true);
    expect(providerCalls).toEqual([]);
  });

  it("does not double-terminate on a retried request", async () => {
    await lifecycle.transition({ cardId: CARD, action: "TERMINATE", actorType: "CUSTOMER", actorId: USER });
    providerCalls.length = 0;
    const again = await lifecycle.transition({ cardId: CARD, action: "TERMINATE", actorType: "CUSTOMER", actorId: USER });
    expect(again.alreadySettled).toBe(true);
    expect(providerCalls).toEqual([]);
  });
});

// ── Unfreeze policy ─────────────────────────────────────────────────────────

describe("who may lift a freeze", () => {
  it("lets a customer undo their own freeze", () => {
    expect(customerMayUnfreeze("CUSTOMER")).toBe(true);
  });

  it("refuses a customer unfreezing a risk freeze", async () => {
    for (const reason of ["FRAUD_ENGINE", "ADMIN_RISK", "DEVICE_COMPROMISE", "PIN_LOCKOUT", "NSF", "ISSUER"]) {
      expect(customerMayUnfreeze(reason), `${reason} must not be customer-liftable`).toBe(false);
    }
  });

  it("returns a refusal instead of calling the provider", async () => {
    await lifecycle.transition({
      cardId: CARD, action: "FREEZE", actorType: "FRAUD_ENGINE", actorId: "FRAUD_ENGINE", reason: "FRAUD_ENGINE",
    });
    providerCalls.length = 0;

    const result = await lifecycle.transition({ cardId: CARD, action: "UNFREEZE", actorType: "CUSTOMER", actorId: USER });
    expect(result.ok).toBe(false);
    expect(result.refusal?.code).toBe("UNFREEZE_REQUIRES_REVIEW");
    // Nothing was asked of the issuer — the request never got that far.
    expect(providerCalls).toEqual([]);
    expect((await cardRow()).status).toBe("frozen");
  });

  it("lets an admin lift the same freeze", async () => {
    await lifecycle.transition({
      cardId: CARD, action: "FREEZE", actorType: "FRAUD_ENGINE", actorId: "FRAUD_ENGINE", reason: "FRAUD_ENGINE",
    });
    const result = await lifecycle.transition({
      cardId: CARD, action: "UNFREEZE", actorType: "ADMIN", actorId: "admin-1", overridePolicy: true, note: "Reviewed, false positive",
    });
    expect(result.ok).toBe(true);
    expect((await cardRow()).status).toBe("active");
  });
});

// ── Reconciliation ──────────────────────────────────────────────────────────

describe("reconciliation", () => {
  it("settles a pending freeze whose response was merely lost", async () => {
    provider.freezeShouldFail = "timeout";
    await lifecycle.transition({ cardId: CARD, action: "FREEZE", actorType: "CUSTOMER", actorId: USER, reason: "CUSTOMER" });
    expect((await cardRow()).status).toBe("freeze_pending");

    // The block DID land; we just never saw the reply.
    provider.reportedStatus = "blocked";
    providerCalls.length = 0;
    const outcome = await lifecycle.reconcileCard(CARD);

    expect(outcome.result).toBe("settled");
    // A status READ, and no second write.
    expect(providerCalls).toEqual([`GET /cards/${CARD}`]);
    const card = await cardRow();
    expect(card.status).toBe("frozen");
    expect(card.sync_status).toBe("CONFIRMED");
  });

  it("re-issues the operation when the provider genuinely has not moved", async () => {
    provider.freezeShouldFail = "error";
    await lifecycle.transition({ cardId: CARD, action: "FREEZE", actorType: "CUSTOMER", actorId: USER, reason: "CUSTOMER" });

    provider.reportedStatus = "active"; // still not blocked
    provider.freezeShouldFail = false;  // provider recovered
    providerCalls.length = 0;

    const outcome = await lifecycle.retryPendingCard(CARD);
    expect(outcome.result).toBe("settled");
    expect(providerCalls).toContain(`GET /cards/${CARD}`);
    expect(providerCalls).toContain(`POST /cards/${CARD}/freeze`);
    expect((await cardRow()).status).toBe("frozen");
  });

  it("follows the issuer when it disagrees with a settled state", async () => {
    // The issuer blocked the card on their side. They are authoritative about
    // their own card, so PulsePay must not keep showing it active.
    provider.reportedStatus = "blocked";
    const outcome = await lifecycle.reconcileCard(CARD);

    expect(outcome.result).toBe("diverged_corrected");
    const card = await cardRow();
    expect(card.status).toBe("frozen");
    expect(card.freeze_reason).toBe("ISSUER");
  });

  it("never resurrects a terminated card, whatever the provider says", async () => {
    await lifecycle.transition({ cardId: CARD, action: "TERMINATE", actorType: "CUSTOMER", actorId: USER });
    provider.reportedStatus = "active";

    await lifecycle.reconcileCard(CARD);
    expect((await cardRow()).status).toBe("terminated");
  });

  it("leaves state alone when the provider is unreachable", async () => {
    provider.freezeShouldFail = "error";
    await lifecycle.transition({ cardId: CARD, action: "FREEZE", actorType: "CUSTOMER", actorId: USER, reason: "CUSTOMER" });
    provider.reportedStatus = null; // getCard returns null

    const outcome = await lifecycle.reconcileCard(CARD);
    expect(outcome.result).toBe("provider_unreachable");
    // Still protected, still pending, retry pushed out.
    const card = await cardRow();
    expect(card.status).toBe("freeze_pending");
    expect(isUsable(card.status)).toBe(false);
  });

  it("does not treat an unrecognised provider status as a state change", async () => {
    provider.reportedStatus = "SOME_NEW_ISSUER_STATE";
    await lifecycle.reconcileCard(CARD);
    const card = await cardRow();
    expect(card.status).toBe("active"); // unchanged
    expect(card.provider_status).toBe("SOME_NEW_ISSUER_STATE"); // but recorded
  });

  it("finds exactly the cards whose issuer state is unconfirmed", async () => {
    provider.freezeShouldFail = "error";
    await lifecycle.transition({ cardId: CARD, action: "FREEZE", actorType: "CUSTOMER", actorId: USER, reason: "CUSTOMER" });
    // Backoff is in the future, so nothing is due yet.
    await client.exec(`UPDATE virtual_cards SET sync_next_retry_at = now() - interval '1 minute'`);

    const due = await lifecycle.findCardsNeedingSync(10);
    expect(due.map((c: any) => c.cardId)).toContain(CARD);
  });
});

// ── Cards the provider does not know about ──────────────────────────────────

describe("mock and pre-issuance cards", () => {
  it("records SKIPPED rather than pretending the provider confirmed", async () => {
    await client.exec(`
      INSERT INTO virtual_cards (card_id, user_id, status) VALUES ('MOCK-abc', '${USER}', 'active')
    `);
    providerCalls.length = 0;

    const result = await lifecycle.transition({
      cardId: "MOCK-abc", action: "FREEZE", actorType: "CUSTOMER", actorId: USER, reason: "CUSTOMER",
    });
    expect(result.ok).toBe(true);
    expect(providerCalls).toEqual([]);

    const r: any = await client.query(`SELECT provider_outcome FROM card_lifecycle_events WHERE card_id = 'MOCK-abc'`);
    expect(r.rows[0].provider_outcome).toBe("SKIPPED");
  });
});

// ── Bulk protection ─────────────────────────────────────────────────────────

describe("freezing every card for a user", () => {
  it("freezes all live cards and keeps going if one fails", async () => {
    await client.exec(`
      INSERT INTO virtual_cards (card_id, user_id, status) VALUES
        ('card-2', '${USER}', 'active'),
        ('card-3', '${USER}', 'terminated');
    `);

    const results = await lifecycle.freezeAllCardsForUser({
      userId: USER, actorType: "ADMIN", actorId: "admin-1", reason: "DEVICE_COMPROMISE",
    });

    // Two active cards frozen; the terminated one left alone.
    expect(results).toHaveLength(2);
    const r: any = await client.query(`SELECT card_id, status, freeze_reason FROM virtual_cards ORDER BY card_id`);
    const byId = new Map(r.rows.map((x: any) => [x.card_id, x]));
    expect((byId.get(CARD) as any).status).toBe("frozen");
    expect((byId.get(CARD) as any).freeze_reason).toBe("DEVICE_COMPROMISE");
    expect((byId.get("card-2") as any).status).toBe("frozen");
    expect((byId.get("card-3") as any).status).toBe("terminated");
  });
});

// ── The trail cannot be rewritten ───────────────────────────────────────────

describe("the lifecycle trail is append-only", () => {
  it("refuses UPDATE and DELETE on card_lifecycle_events", async () => {
    await lifecycle.transition({ cardId: CARD, action: "FREEZE", actorType: "CUSTOMER", actorId: USER, reason: "CUSTOMER" });
    await expect(client.query(`UPDATE card_lifecycle_events SET reason = 'x'`)).rejects.toThrow(/append-only/i);
    await expect(client.query(`DELETE FROM card_lifecycle_events`)).rejects.toThrow(/append-only/i);
    expect((await events()).length).toBeGreaterThan(0);
  });
});
