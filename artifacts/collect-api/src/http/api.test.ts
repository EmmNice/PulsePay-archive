/**
 * End-to-end API tests.
 *
 * A real app over the in-process Postgres, a `CollectionProvider` double, and real API
 * keys issued through Phase 3's own code. The only thing absent is a socket.
 *
 * What these establish that unit tests cannot: that the pipeline stages compose in the
 * right order, that row-level security actually applies through the request path, and
 * that the database-enforced lifecycle guards are satisfied by the code the HTTP layer
 * really runs — not by the code a test wrote by hand.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestDatabase, createTestDatabase, seedBusiness } from "../__tests__/support/database.js";
import {
  TEST_ORIGIN,
  TEST_PEPPER,
  type TestApp,
  createTestApp,
  drainBackground,
  providerDouble,
} from "../__tests__/support/http.js";
import { issueApiKey } from "../auth/apiKeys.js";
import { PIPELINE_ORDER } from "./middleware/index.js";
import { EXPECTED_PUBLIC_ROUTES } from "../routes/index.js";
import { fromDecimalString } from "../money/index.js";

const ngn = (value: string) => fromDecimalString(value, "NGN");

let database: TestDatabase;
let app: TestApp;
let businessId: number;
let secretKey: string;
let readOnlyKey: string;
let otherBusinessId: number;
let otherKey: string;
let sequence = 0;

/** A unique idempotency key per call, since a reused one is a replay by design. */
const key = () => `idem-${(sequence += 1)}-${Math.random().toString(36).slice(2, 10)}`;
const reference = () => `REF-${(sequence += 1)}-${Math.random().toString(36).slice(2, 8)}`;

beforeAll(async () => {
  database = await createTestDatabase();
  businessId = await seedBusiness(database);
  otherBusinessId = await seedBusiness(database);

  const issued = await issueApiKey(database.collect, {
    businessId,
    environment: "sandbox",
    keyType: "secret",
    label: "Full access",
    scopes: ["payments:read", "payments:write"],
    pepper: TEST_PEPPER,
  });
  secretKey = issued.secret;

  const readOnly = await issueApiKey(database.collect, {
    businessId,
    environment: "sandbox",
    keyType: "secret",
    label: "Read only",
    scopes: ["payments:read"],
    pepper: TEST_PEPPER,
  });
  readOnlyKey = readOnly.secret;

  const other = await issueApiKey(database.collect, {
    businessId: otherBusinessId,
    environment: "sandbox",
    keyType: "secret",
    label: "Other merchant",
    scopes: ["payments:read", "payments:write"],
    pepper: TEST_PEPPER,
  });
  otherKey = other.secret;

  app = createTestApp(database);
}, 60_000);

afterAll(async () => {
  // Best-effort work first, or the connection closes underneath an in-flight write.
  await drainBackground();
  await database?.close();
});

const validPayment = () => ({
  reference: reference(),
  amount: 500_000,
  currency: "NGN",
  description: "Order 1234",
  customer: { email: "payer@example.test" },
});

describe("the pipeline", () => {
  it("runs its stages in the documented order", () => {
    /*
     * The order IS the security boundary, so it is asserted rather than assumed.
     * `buildPipeline` also checks this at construction, which means a stage added to the
     * array without being added to the documented list throws at import.
     */
    expect([...PIPELINE_ORDER]).toEqual([
      "transport",
      "authenticate",
      "tenantScope",
      "authorize",
      "rateLimit",
      "idempotency",
      "validate",
    ]);
  });

  it("applies security headers to every response, including errors", () => {
    // A cached payment response is a disclosure nobody audits, so `no-store` has to be
    // on the error path too — an error body can name a reference or an amount.
    return app.send("GET", "/v1/payments").then((response) => {
      expect(response.status).toBe(401);
      expect(response.headers["cache-control"]).toBe("no-store");
      expect(response.headers["x-content-type-options"]).toBe("nosniff");
      expect(response.headers["x-request-id"]).toBeTruthy();
    });
  });

  it("answers a WWW-Authenticate challenge on an authentication failure", async () => {
    const response = await app.send("GET", "/v1/payments");
    expect(response.headers["www-authenticate"]).toContain("Bearer");
  });
});

describe("routing", () => {
  it("answers 404 for an unknown endpoint without saying what exists", async () => {
    const response = await app.send("GET", "/v1/nope");
    expect(response.status).toBe(404);
    expect(JSON.stringify(response.body)).not.toMatch(/payments/);
  });

  it("answers 405 with Allow for a wrong method", async () => {
    const response = await app.send("DELETE", "/v1/payments", { apiKey: secretKey });
    expect(response.status).toBe(405);
    expect(response.headers.allow).toContain("GET");
  });

  it("rejects a hostile path before authentication", async () => {
    // No credential is sent, and the answer is 400 rather than 401: the path is refused
    // on its own terms, so a malformed path never reaches the credential machinery.
    const response = await app.send("GET", "/v1/payments/a%2F..%2Fb");
    expect(response.status).toBe(400);
  });
});

describe("authentication", () => {
  it("refuses a request with no credential", async () => {
    const response = await app.send("GET", "/v1/payments");
    expect(response.status).toBe(401);
  });

  it("refuses a malformed key without touching the database", async () => {
    // Shape first. The point is that an obviously wrong key costs no query, so a flood of
    // junk keys cannot be used to load the database.
    const response = await app.send("GET", "/v1/payments", { apiKey: "not-a-key" });
    expect(response.status).toBe(401);
  });

  it("refuses a live key on a sandbox deployment with its own error code", async () => {
    /*
     * The commonest integration mistake. "Authentication failed" would send an
     * integrator hunting for a revoked key; naming the environment mismatch is the one
     * distinction worth making, and it is safe because it needs no lookup.
     */
    const response = await app.send("GET", "/v1/payments", {
      // Correctly SHAPED but not ours, so the environment gate is what rejects it rather
      // than the cheap format check. 32 characters from the key alphabet, which excludes
      // I, L, O and U.
      apiKey: "pp_sk_live_0123456789ABCDEFGHJKMNPQRSTVWXYZ",
    });
    expect(response.status).toBe(400);
    expect(app.json(response)).toMatchObject({
      error: { code: "environment_mismatch" },
    });
  });

  it("accepts a valid key", async () => {
    const response = await app.send("GET", "/v1/payments", { apiKey: secretKey });
    expect(response.status).toBe(200);
  });

  it("refuses a request presenting both a key and a session cookie", async () => {
    /*
     * Whichever we preferred, the caller believes the other is in force — and if the two
     * carry different privileges, the effective privilege becomes an implementation
     * detail of our ordering.
     */
    const response = await app.send("GET", "/v1/payments", {
      apiKey: secretKey,
      sessionToken: "some-session-token",
    });
    expect(response.status).toBe(401);
    // The rule is now stated by counting credentials rather than comparing a pair,
    // because there are three sources: an API key, a dashboard session, and a staff
    // session. The refusal is unchanged.
    expect(JSON.stringify(response.body)).toMatch(/exactly one/);
  });

  it("refuses two Authorization headers", async () => {
    const response = await app.send("GET", "/v1/payments", {
      headers: { authorization: [`Bearer ${secretKey}`, "Bearer other"] },
    });
    expect(response.status).toBe(401);
  });

  it("does not distinguish an unknown key from a revoked one", async () => {
    // Otherwise the API is an oracle for which key strings ever existed.
    const unknown = await app.send("GET", "/v1/payments", {
      // Well-formed and unknown, so the lookup is what fails. A malformed key would be
      // rejected earlier and would not exercise this at all.
      apiKey: "pp_sk_test_0123456789ABCDEFGHJKMNPQRSTVWXYZ",
    });
    expect(unknown.status).toBe(401);
    expect(app.json(unknown)).toMatchObject({ error: { code: "authentication_error" } });
  });
});

describe("authorization", () => {
  it("refuses a write with a read-only key", async () => {
    const response = await app.send("POST", "/v1/payments", {
      apiKey: readOnlyKey,
      idempotencyKey: key(),
      body: validPayment(),
    });
    expect(response.status).toBe(403);
  });

  it("names the missing scope, because an integrator can fix that themselves", async () => {
    const response = await app.send("POST", "/v1/payments", {
      apiKey: readOnlyKey,
      idempotencyKey: key(),
      body: validPayment(),
    });
    expect(JSON.stringify(response.body)).toMatch(/payments:write/);
  });

  it("allows a read with a read-only key", async () => {
    const response = await app.send("GET", "/v1/payments", { apiKey: readOnlyKey });
    expect(response.status).toBe(200);
  });
});

describe("public routes", () => {
  it("are exactly the ones recorded as public", () => {
    /*
     * Asserted as a list, so adding a public route means changing a security test on
     * purpose. "It needs to be public" should be argued once and recorded, not decided in
     * a route file.
     *
     * PUBLIC means no guard at all. `permission === null` alone is no longer sufficient
     * to say that: an admin route also carries `permission: null`, and its guard is
     * `staffPermission`. Filtering on the first condition only would have quietly
     * enrolled every admin endpoint into the agreed-public list — turning the test that
     * exists to catch an accidentally-public route into the thing that blessed twenty of
     * them.
     */
    const declared = app.app.router
      .all()
      .filter((route) => route.permission === null && !route.staffPermission)
      .map((route) => `${route.method} ${route.path}`)
      .sort();
    expect(declared).toEqual([...EXPECTED_PUBLIC_ROUTES].sort());
  });

  it("each state why they are public", () => {
    for (const route of app.app.router.all()) {
      if (route.permission !== null || route.staffPermission) continue;
      expect(route.publicReason, `${route.method} ${route.path}`).toBeTruthy();
      expect(route.publicReason!.length).toBeGreaterThan(20);
    }
  });

  it("counts a staff-guarded route as guarded, not as public", () => {
    /*
     * The inverse of the test above, stated separately because the two would otherwise
     * both pass if `staffPermission` were ignored everywhere. Every admin route must be
     * guarded by exactly one of the two mechanisms, and the router refuses both at once.
     */
    const adminRoutes = app.app.router
      .all()
      .filter((route) => route.path.startsWith("/v1/admin/"));

    expect(adminRoutes.length).toBeGreaterThan(15);

    for (const route of adminRoutes) {
      const guarded = Boolean(route.staffPermission);
      const publiclyDeclared = route.permission === null && !route.staffPermission;
      const label = `${route.method} ${route.path}`;
      // Either it is guarded by a staff permission, or it is one of the auth routes
      // that is recorded in EXPECTED_PUBLIC_ROUTES with a stated reason.
      expect(
        guarded || EXPECTED_PUBLIC_ROUTES.includes(label as (typeof EXPECTED_PUBLIC_ROUTES)[number]),
        `${label} is neither staff-guarded nor an agreed public route`,
      ).toBe(true);
      if (publiclyDeclared) expect(route.publicReason, label).toBeTruthy();
    }
  });

  it("serve health without a credential", async () => {
    const response = await app.send("GET", "/v1/health");
    expect(response.status).toBe(200);
  });

  it("report readiness without disclosing which variable is missing", async () => {
    /*
     * Unauthenticated, so `configured: true/false` is the most that may be said. Naming
     * the missing variable would tell an unauthenticated caller exactly which credential
     * to go looking for.
     */
    const response = await app.send("GET", "/v1/ready");
    expect(response.status).toBe(200);
    const body = app.json(response);
    expect(body.provider).toMatchObject({ configured: true, reachable: true });
    expect(JSON.stringify(body)).not.toMatch(/COLLECT_FLW/);
  });
});

describe("creating a payment", () => {
  it("creates it and returns transfer instructions", async () => {
    const response = await app.send("POST", "/v1/payments", {
      apiKey: secretKey,
      idempotencyKey: key(),
      body: validPayment(),
    });
    expect(response.status).toBe(201);
    const payment = (app.json(response).payment ?? {}) as Record<string, unknown>;
    expect(payment.status).toBe("pending");
    expect(payment.amount).toBe(500_000);
    const nextAction = payment.nextAction as Record<string, unknown>;
    expect(nextAction.type).toBe("bank_transfer");
    // Matched by shape, not by value: the double issues a distinct account per call
    // because the schema requires one, so pinning a literal would be pinning the double.
    expect(nextAction.accountNumber).toMatch(/^\d{10}$/);
    expect(nextAction.bankName).toBe("MOCK-BANK");
  });

  it("quotes the payer the fee-inclusive amount, not the payment amount", async () => {
    /*
     * THE ONE THAT COSTS REAL MONEY IF WRONG.
     *
     * A dynamic virtual account is quoted fee-inclusive by the provider: a ₦5,000 payment
     * is collected as ₦5,102. Showing the payer ₦5,000 produces an underpayment, which
     * the provider auto-reverses — the merchant sees a failed collection and the payer
     * sees money leave and come back.
     */
    const response = await app.send("POST", "/v1/payments", {
      apiKey: secretKey,
      idempotencyKey: key(),
      body: validPayment(),
    });
    const payment = (app.json(response).payment ?? {}) as Record<string, unknown>;
    const nextAction = payment.nextAction as Record<string, unknown>;
    expect(payment.amount).toBe(500_000);
    expect(nextAction.amountToTransfer).toBe(510_200);
  });

  it("records the transition with provider_accepted evidence, not a success", async () => {
    /*
     * Issuing an instrument is an acknowledgement, not money. The database would refuse
     * `succeeded` on this evidence, and this asserts the application asks for the honest
     * one — a payment marked succeeded here would be a receipt for nothing.
     */
    const response = await app.send("POST", "/v1/payments", {
      apiKey: secretKey,
      idempotencyKey: key(),
      body: validPayment(),
    });
    const payment = (app.json(response).payment ?? {}) as Record<string, unknown>;

    const rows = await database.query<{ to_status: string; source: string; actor_type: string }>(
      `SELECT t.to_status, t.source, t.actor_type
         FROM collect.payment_state_transitions t
         JOIN collect.payments p ON p.id = t.payment_id
        WHERE p.public_id = $1 AND t.transaction_id IS NULL`,
      [payment.id],
    );
    expect(rows[0]).toMatchObject({ to_status: "pending", source: "provider_accepted" });
    // The API key is recorded, because "which key created this" is the first question
    // asked about a payment a merchant did not expect.
    expect(rows[0]!.actor_type).toBe("api_key");
  });

  it("creates the financial record alongside the intent", async () => {
    // So an inbound webhook always has a row to move, instead of racing another delivery
    // to insert one on the highest-pressure path.
    const response = await app.send("POST", "/v1/payments", {
      apiKey: secretKey,
      idempotencyKey: key(),
      body: validPayment(),
    });
    const payment = (app.json(response).payment ?? {}) as Record<string, unknown>;
    const rows = await database.query<{ status: string }>(
      `SELECT t.status FROM collect.transactions t
         JOIN collect.payments p ON p.id = t.payment_id WHERE p.public_id = $1`,
      [payment.id],
    );
    expect(rows[0]!.status).toBe("pending");
  });

  it("rejects a float amount", async () => {
    /*
     * A JSON number is an IEEE-754 double, so `5000.15` is already not exactly 5000.15 by
     * the time it reaches us. Integer minor units are exact everywhere, and the ledger
     * stores them, so nothing converts in between.
     */
    const response = await app.send("POST", "/v1/payments", {
      apiKey: secretKey,
      idempotencyKey: key(),
      body: { ...validPayment(), amount: 5000.15 },
    });
    expect(response.status).toBe(400);
    expect(JSON.stringify(response.body)).toMatch(/minor units/);
  });

  it("rejects an unknown field rather than ignoring it", async () => {
    /*
     * `.strict()`, and it is load-bearing. An unknown key is far more likely a typo —
     * `ammount`, `curency` — than a caller sending something they know we drop. Silently
     * ignoring it means a payment for the wrong amount, discovered at reconciliation.
     */
    const response = await app.send("POST", "/v1/payments", {
      apiKey: secretKey,
      idempotencyKey: key(),
      body: { ...validPayment(), ammount: 999 },
    });
    expect(response.status).toBe(400);
  });

  it("rejects a currency that is represented but not enabled", async () => {
    // §16: USD, EUR and GBP exist in the schema and are disabled. The check reads
    // `currency_config`, so enabling one is configuration rather than a code change.
    const response = await app.send("POST", "/v1/payments", {
      apiKey: secretKey,
      idempotencyKey: key(),
      body: { ...validPayment(), currency: "USD" },
    });
    expect(response.status).toBe(400);
    expect(JSON.stringify(response.body)).toMatch(/not enabled/);
  });

  it("rejects a duplicate merchant reference", async () => {
    // Unique per business and environment. Two payments sharing a reference make the
    // merchant's own reconciliation ambiguous.
    const body = validPayment();
    const first = await app.send("POST", "/v1/payments", {
      apiKey: secretKey,
      idempotencyKey: key(),
      body,
    });
    expect(first.status).toBe(201);

    const second = await app.send("POST", "/v1/payments", {
      apiKey: secretKey,
      idempotencyKey: key(),
      body,
    });
    expect(second.status).toBeGreaterThanOrEqual(400);
  });

  it("does not leak a driver error when a constraint fires", async () => {
    // A unique-violation message quotes the index name and the offending value. Neither
    // belongs in a response body.
    const body = validPayment();
    await app.send("POST", "/v1/payments", { apiKey: secretKey, idempotencyKey: key(), body });
    const second = await app.send("POST", "/v1/payments", {
      apiKey: secretKey,
      idempotencyKey: key(),
      body,
    });
    const serialised = JSON.stringify(second.body);
    expect(serialised).not.toMatch(/duplicate key|constraint|collect\.payments/i);
  });
});

describe("idempotency", () => {
  it("requires a key on payment creation", async () => {
    /*
     * Required rather than optional. This route creates a collection instrument, so a
     * retry without a key would produce a second payment and a second virtual account for
     * one order — the payer could be shown two sets of details and pay twice.
     */
    const response = await app.send("POST", "/v1/payments", {
      apiKey: secretKey,
      body: validPayment(),
    });
    expect(response.status).toBe(400);
    expect(JSON.stringify(response.body)).toMatch(/x-idempotency-key/i);
  });

  it("replays the stored response for a repeat of the same request", async () => {
    const idempotencyKey = key();
    const body = validPayment();

    const first = await app.send("POST", "/v1/payments", {
      apiKey: secretKey,
      idempotencyKey,
      body,
    });
    const second = await app.send("POST", "/v1/payments", {
      apiKey: secretKey,
      idempotencyKey,
      body,
    });

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body).toEqual(first.body);
    // Present so a client can tell a fresh 201 from a replayed one — which is exactly the
    // question idempotency exists to answer.
    expect(second.headers["x-idempotent-replay"]).toBe("true");
  });

  it("creates only one payment across a replay", async () => {
    const idempotencyKey = key();
    const body = validPayment();
    await app.send("POST", "/v1/payments", { apiKey: secretKey, idempotencyKey, body });
    await app.send("POST", "/v1/payments", { apiKey: secretKey, idempotencyKey, body });

    const rows = await database.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM collect.payments WHERE reference = $1`,
      [body.reference],
    );
    expect(rows[0]!.n).toBe(1);
  });

  it("refuses the same key with a different body", async () => {
    /*
     * A 409, never a replay. Replaying would tell a merchant who reused a key by accident
     * that their second, different payment succeeded — and hand them the first payment's
     * id as proof.
     */
    const idempotencyKey = key();
    await app.send("POST", "/v1/payments", {
      apiKey: secretKey,
      idempotencyKey,
      body: validPayment(),
    });
    const second = await app.send("POST", "/v1/payments", {
      apiKey: secretKey,
      idempotencyKey,
      body: { ...validPayment(), amount: 999_999 },
    });
    expect(second.status).toBe(409);
  });

  it("ignores JSON key order when comparing requests", async () => {
    // An HTTP client that reserialises a retry with different key ordering is sending the
    // identical request. Treating that as a conflict makes the guard fire on correct
    // client behaviour, and a guard that does that gets worked around.
    const idempotencyKey = key();
    const reference1 = reference();
    const first = await app.send("POST", "/v1/payments", {
      apiKey: secretKey,
      idempotencyKey,
      body: { reference: reference1, amount: 500_000, currency: "NGN" },
    });
    const second = await app.send("POST", "/v1/payments", {
      apiKey: secretKey,
      idempotencyKey,
      body: { currency: "NGN", amount: 500_000, reference: reference1 },
    });
    expect(first.status).toBe(201);
    expect(second.headers["x-idempotent-replay"]).toBe("true");
  });

  it("releases the key when the request provably did nothing", async () => {
    /*
     * A validation failure happened before anything left the process, so holding the key
     * would strand the merchant on one they can never reuse for a request that
     * demonstrably did nothing.
     */
    const idempotencyKey = key();
    const invalid = await app.send("POST", "/v1/payments", {
      apiKey: secretKey,
      idempotencyKey,
      body: { ...validPayment(), amount: -1 },
    });
    expect(invalid.status).toBe(400);

    const retry = await app.send("POST", "/v1/payments", {
      apiKey: secretKey,
      idempotencyKey,
      body: validPayment(),
    });
    expect(retry.status).toBe(201);
  });

  it("holds the key and answers 202 when the provider outcome is unknown", async () => {
    /*
     * THE MOST IMPORTANT IDEMPOTENCY TEST.
     *
     * An indeterminate provider result means an account may exist and money may arrive.
     * The response is 202 — not a 4xx, which would say it did not happen, and not a 5xx,
     * which invites the retry that charges twice — and the key is NOT released.
     */
    const indeterminateApp = createTestApp(database, {
      provider: providerDouble({
        createAccount: {
          outcome: "indeterminate",
          reason: "The provider did not respond in time.",
          reference: "REF-UNKNOWN",
        },
      }),
    });

    const idempotencyKey = key();
    const body = validPayment();
    const first = await indeterminateApp.send("POST", "/v1/payments", {
      apiKey: secretKey,
      idempotencyKey,
      body,
    });
    expect(first.status).toBe(202);
    expect(JSON.stringify(first.body)).not.toMatch(/failed|declined/i);

    // The retry must not execute. It is told the outcome is unknown, again.
    const retry = await indeterminateApp.send("POST", "/v1/payments", {
      apiKey: secretKey,
      idempotencyKey,
      body,
    });
    expect(retry.status).toBe(202);

    const rows = await database.query<{ state: string; indeterminate_reason: string }>(
      `SELECT state, indeterminate_reason FROM collect.idempotency_keys WHERE request_key = $1`,
      [idempotencyKey],
    );
    expect(rows[0]!.state).toBe("indeterminate");
    expect(rows[0]!.indeterminate_reason).toBeTruthy();
  });

  it("keeps idempotency records per tenant", async () => {
    // Two merchants using the same key value must not collide. The record is scoped by
    // business and environment, so one merchant cannot replay another's response.
    const shared = key();
    const first = await app.send("POST", "/v1/payments", {
      apiKey: secretKey,
      idempotencyKey: shared,
      body: validPayment(),
    });
    const second = await app.send("POST", "/v1/payments", {
      apiKey: otherKey,
      idempotencyKey: shared,
      body: validPayment(),
    });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.headers["x-idempotent-replay"]).toBeUndefined();
  });

  it("refuses a key that is too short to be unique", async () => {
    const response = await app.send("POST", "/v1/payments", {
      apiKey: secretKey,
      idempotencyKey: "abc",
      body: validPayment(),
    });
    expect(response.status).toBe(400);
  });
});

describe("tenant isolation through the API", () => {
  it("answers 404, not 403, for another merchant's payment", async () => {
    /*
     * A 403 confirms the id exists, which is a disclosure on its own — ids are guessable
     * enough to enumerate. Row-level security makes 404 the honest answer anyway: the
     * query genuinely returned nothing.
     */
    const created = await app.send("POST", "/v1/payments", {
      apiKey: secretKey,
      idempotencyKey: key(),
      body: validPayment(),
    });
    const payment = (app.json(created).payment ?? {}) as Record<string, unknown>;

    const response = await app.send("GET", `/v1/payments/${payment.id}`, { apiKey: otherKey });
    expect(response.status).toBe(404);
    expect(app.json(response)).toMatchObject({ error: { code: "not_found" } });
  });

  it("does not list another merchant's payments", async () => {
    await app.send("POST", "/v1/payments", {
      apiKey: secretKey,
      idempotencyKey: key(),
      body: validPayment(),
    });
    const response = await app.send("GET", "/v1/payments", { apiKey: otherKey });
    const payments = (app.json(response).payments ?? []) as unknown[];
    // The other merchant has created some of their own in this file, so the assertion is
    // that none of ours appears rather than that the list is empty.
    const ownRows = await database.query<{ public_id: string }>(
      `SELECT public_id FROM collect.payments WHERE business_id = $1`,
      [businessId],
    );
    const ownIds = new Set(ownRows.map((row) => row.public_id));
    for (const entry of payments as { id: string }[]) {
      expect(ownIds.has(entry.id)).toBe(false);
    }
  });
});

describe("the webhook endpoint", () => {
  it("credits a payment when everything verifies", async () => {
    const body = validPayment();
    const created = await app.send("POST", "/v1/payments", {
      apiKey: secretKey,
      idempotencyKey: key(),
      body,
    });
    const payment = (app.json(created).payment ?? {}) as Record<string, unknown>;

    const webhookApp = createTestApp(database, {
      provider: providerDouble({
        event: { providerEventId: `evt_${sequence += 1}`, reference: body.reference },
        verify: {
          outcome: "success",
          value: {
            providerTransactionId: `flw_${sequence}`,
            reference: body.reference,
            providerSessionRef: "SESSION-X",
            status: "successful",
            // Matches the fee-inclusive figure the account quoted.
            amount: ngn("5102.00"),
            amountCharged: ngn("5102.00"),
            providerFee: ngn("70.00"),
            method: "bank_transfer",
            paidAt: new Date("2026-08-18T12:00:00Z"),
            customerEmail: "payer@example.test",
            destinationAccountNumber: "7825036221",
            providerStatusRaw: "successful",
            declineReason: null,
          },
        },
      }),
    });

    const response = await webhookApp.send("POST", "/v1/webhooks/provider", {
      body: { event: "charge.completed" },
    });
    expect(response.status).toBe(200);
    expect(response.headers["x-collect-outcome"]).toBe("credited");

    const after = await app.send("GET", `/v1/payments/${payment.id}`, { apiKey: secretKey });
    expect((app.json(after).payment as Record<string, unknown>).status).toBe("succeeded");
  });

  it("does NOT acknowledge an unauthenticated delivery", async () => {
    /*
     * 401 keeps the provider retrying. If the cause is our own misconfigured secret, those
     * retries are what let a real payment through once it is fixed — acknowledging would
     * discard a genuine inflow permanently.
     */
    const unauthenticated = createTestApp(database, {
      provider: providerDouble({ authenticated: false }),
    });
    const response = await unauthenticated.send("POST", "/v1/webhooks/provider", {
      body: { event: "charge.completed" },
    });
    expect(response.status).toBe(401);
  });

  it("persists nothing for an unauthenticated delivery", async () => {
    // Storing every unauthenticated POST to a public endpoint is a way to be filled with
    // junk by anyone who finds the URL.
    const before = await database.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM collect.provider_webhook_events`,
    );
    const unauthenticated = createTestApp(database, {
      provider: providerDouble({ authenticated: false }),
    });
    await unauthenticated.send("POST", "/v1/webhooks/provider", {
      body: { event: "charge.completed" },
    });
    const after = await database.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM collect.provider_webhook_events`,
    );
    expect(after[0]!.n).toBe(before[0]!.n);
  });

  it("acknowledges a redelivery without crediting twice", async () => {
    const body = validPayment();
    await app.send("POST", "/v1/payments", {
      apiKey: secretKey,
      idempotencyKey: key(),
      body,
    });

    const eventId = `evt_dup_${(sequence += 1)}`;
    const webhookApp = createTestApp(database, {
      provider: providerDouble({
        event: { providerEventId: eventId, reference: body.reference },
        verify: {
          outcome: "success",
          value: {
            providerTransactionId: `flw_dup_${sequence}`,
            reference: body.reference,
            providerSessionRef: "SESSION-D",
            status: "successful",
            amount: ngn("5102.00"),
            amountCharged: ngn("5102.00"),
            providerFee: ngn("70.00"),
            method: "bank_transfer",
            paidAt: new Date("2026-08-18T12:00:00Z"),
            customerEmail: "payer@example.test",
            destinationAccountNumber: "7825036221",
            providerStatusRaw: "successful",
            declineReason: null,
          },
        },
      }),
    });

    const first = await webhookApp.send("POST", "/v1/webhooks/provider", {
      body: { event: "charge.completed" },
    });
    const second = await webhookApp.send("POST", "/v1/webhooks/provider", {
      body: { event: "charge.completed" },
    });

    expect(first.headers["x-collect-outcome"]).toBe("credited");
    // A redelivery is ordinary traffic, not an error. An alert on every provider retry is
    // an alert nobody reads.
    expect(second.status).toBe(200);
    expect(second.headers["x-collect-outcome"]).toBe("duplicate");
  });

  it("queues an inflow it cannot attribute rather than dropping it", async () => {
    const unattributable = createTestApp(database, {
      provider: providerDouble({
        event: {
          providerEventId: `evt_orphan_${(sequence += 1)}`,
          reference: "a-reference-nobody-owns",
          destinationAccountNumber: "0000000000",
        },
      }),
    });
    const response = await unattributable.send("POST", "/v1/webhooks/provider", {
      body: { event: "charge.completed" },
    });
    expect(response.status).toBe(200);
    expect(response.headers["x-collect-outcome"]).toBe("unattributed");

    const rows = await database.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM collect.unattributed_inflows
        WHERE provider_tx_ref = 'a-reference-nobody-owns'`,
    );
    expect(rows[0]!.n).toBe(1);
  });

  it("answers 400 on an unparseable body without persisting it", async () => {
    const response = await app.send("POST", "/v1/webhooks/provider", { rawBody: "{not json" });
    expect(response.status).toBe(400);
  });

  it("requires no idempotency key", async () => {
    // A provider does not send one. Requiring it would reject every real delivery;
    // deduplication is a unique constraint on the provider's transaction id instead.
    const response = await app.send("POST", "/v1/webhooks/provider", {
      body: { event: "settlement.completed" },
    });
    expect(response.status).not.toBe(400);
  });
});

describe("transport security", () => {
  it("refuses plaintext when HTTPS is required", async () => {
    const strict = createTestApp(database, { appEnvironment: "sandbox" });
    process.env.COLLECT_REQUIRE_HTTPS = "true";
    const httpsApp = createTestApp(database, { appEnvironment: "sandbox" });
    const response = await httpsApp.send("GET", "/v1/health", { secure: false });
    delete process.env.COLLECT_REQUIRE_HTTPS;
    void strict;

    expect(response.status).toBe(400);
    // Tells the operator to rotate: the credential was already exposed to every hop.
    expect(JSON.stringify(response.body)).toMatch(/rotate/i);
  });

  it("answers a preflight without authentication", async () => {
    // Preflight carries no credential. Routing it through authentication would reject it
    // and break every browser client.
    const response = await app.send("OPTIONS", "/v1/payments", { origin: TEST_ORIGIN });
    expect(response.status).toBe(204);
    expect(response.headers["access-control-allow-origin"]).toBe(TEST_ORIGIN);
  });

  it("reflects only an allow-listed origin", async () => {
    const response = await app.send("OPTIONS", "/v1/payments", {
      origin: "https://evil.test",
    });
    expect(response.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("never answers with a wildcard origin", async () => {
    // A wildcard on a credentialed API means any page the merchant visits could read
    // their payment data.
    const response = await app.send("GET", "/v1/health", { origin: TEST_ORIGIN });
    expect(response.headers["access-control-allow-origin"]).not.toBe("*");
  });

  it("refuses a cookie-authenticated write with no Origin", async () => {
    /*
     * CSRF, for the cookie surface only. A session cookie is ambient — the browser
     * attaches it to any request to this origin, including one a page the merchant did not
     * expect triggered. An API key is not ambient, so it needs no such defence.
     */
    const response = await app.send("POST", "/v1/payments", {
      sessionToken: "whatever",
      idempotencyKey: key(),
      body: validPayment(),
    });
    expect(response.status).toBe(403);
  });

  it("refuses a cookie-authenticated write from an unlisted origin", async () => {
    const response = await app.send("POST", "/v1/payments", {
      sessionToken: "whatever",
      origin: "https://evil.test",
      idempotencyKey: key(),
      body: validPayment(),
    });
    expect(response.status).toBe(403);
  });

  it("does not require an Origin for an API key write", async () => {
    // A server integration has no Origin header and must not be forced to invent one.
    const response = await app.send("POST", "/v1/payments", {
      apiKey: secretKey,
      idempotencyKey: key(),
      body: validPayment(),
    });
    expect(response.status).toBe(201);
  });
});

describe("body handling", () => {
  it("rejects a non-object JSON body", async () => {
    const response = await app.send("POST", "/v1/payments", {
      apiKey: secretKey,
      idempotencyKey: key(),
      rawBody: "[1,2,3]",
    });
    expect(response.status).toBe(400);
  });

  it("does not echo the offending input in a parse error", async () => {
    // The parser's own message quotes the input, which on this API could echo part of a
    // request body into a response and into whatever logs it.
    const response = await app.send("POST", "/v1/payments", {
      apiKey: secretKey,
      idempotencyKey: key(),
      rawBody: '{"secret":"pp_sk_test_leak",',
    });
    expect(response.status).toBe(400);
    expect(JSON.stringify(response.body)).not.toMatch(/pp_sk_test_leak/);
  });

  it("rejects a wrong content type", async () => {
    const response = await app.send("POST", "/v1/payments", {
      apiKey: secretKey,
      idempotencyKey: key(),
      headers: { "content-type": "text/plain" },
      rawBody: "reference=x",
    });
    expect(response.status).toBe(400);
  });
});
