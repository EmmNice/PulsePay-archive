/**
 * SwervAdapter — DTO mapping, scope boundaries, and the money-movement gate.
 *
 * The `SwervClient` transport is mocked, so these tests are about the adapter's
 * judgement rather than HTTP: what it refuses, what it maps, and what it does when
 * the provider answers incompletely.
 *
 * Two behaviours here are load-bearing and easy to get wrong:
 *
 *   - `POST /cards` returns ONLY `{ card_id, message }`, and issuance is
 *     asynchronous. The adapter must never throw after a successful creation just
 *     because the read-back is not ready, because that would orphan a real card at
 *     the provider with its id discarded.
 *   - fund and withdraw must fail closed. The transport exists; the authorisation
 *     to move customer money under undefined ledger rules does not.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createCipheriv } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SwervAdapter, parseSwervTier } from "../../SwervAdapter.js";
import { UnsupportedOperationError, ValidationError, NotFoundError } from "../../../types/errors.js";
import type { SwervVirtualCard } from "../types.js";
import { SwervFundNotSettledError, fundingDefinitelyFailed } from "../fundSettlement.js";

const BUSINESS_ID = "bus_mviuNSMKi74vTY8yvfP6nQ";
const PAN = "5412750112345678";
const CVV = "123";

// ── Mock the client and the customer mapping ─────────────────────────────────

const request = vi.fn();

/**
 * The funding-confirmation schedule as it ships, captured before any test zeroes it.
 *
 * Read at module load on purpose: the `beforeEach` below sets the live value to `[0,0,0]` so the
 * suite does not sleep, and something still has to assert that what production waits is short and
 * bounded. A test reading the live value would only ever confirm its own override.
 */
const REAL_DELAYS = SwervAdapter.FUND_CONFIRM_DELAYS_MS;
vi.mock("../SwervClient.js", async () => {
  const actual = await vi.importActual<typeof import("../SwervClient.js")>("../SwervClient.js");
  return {
    ...actual,
    swervClient: {
      request: (...args: unknown[]) => request(...args),
      describeToken: () => ({ cached: false, expiresInMs: null }),
      resetToken: () => {},
      get configured() {
        return true;
      },
    },
  };
});

const getProviderCustomerId = vi.fn();
vi.mock("../../../providerCustomers.js", () => ({
  getProviderCustomerId: (...args: unknown[]) => getProviderCustomerId(...args),
  saveProviderCustomer: vi.fn(),
  getProviderCustomer: vi.fn(),
  findUserByProviderCustomerId: vi.fn(),
}));

function encryptAsSwerv(payload: unknown): string {
  /*
   * Key from the LAST 16 characters of the business id, IV from the FIRST 16.
   *
   * This was the other way round, matching the module it tests — and because both were wrong together
   * the test passed while card reveal could not have worked for anyone. See the real-envelope test in
   * swerv/__tests__/cardDetails.test.ts, which is anchored to ciphertext this repository did not
   * produce and is therefore the only test here that could have caught it.
   */
  const key = Buffer.from(BUSINESS_ID.slice(-16), "utf8");
  const iv = Buffer.from(BUSINESS_ID.slice(0, 16), "utf8");
  const cipher = createCipheriv("aes-128-cbc", key, iv);
  return Buffer.concat([
    cipher.update(JSON.stringify(payload), "utf8"),
    cipher.final(),
  ]).toString("base64");
}

const swervCard = (over: Partial<SwervVirtualCard> = {}): SwervVirtualCard => ({
  id: "card_123456789",
  currency: "USD",
  issuer: "VISA",
  type: "DEFAULT",
  status: "ACTIVE",
  freeze: false,
  // Wire values are minor units (Swerv-confirmed): 2500 = $25.00.
  balance: 2500,
  masked_pan: "•••• •••• •••• 5678",
  name_on_card: "JANE DOE",
  expiry: "12/28",
  ...over,
});

let adapter: SwervAdapter;

beforeEach(() => {
  process.env.SWERV_BUSINESS_ID = BUSINESS_ID;
  process.env.SWERV_SECRET_KEY = "sk_test_value";
  process.env.SWERV_BASE_URL = "https://sandbox.swervpay.co/api/v1";
  vi.clearAllMocks();
  getProviderCustomerId.mockResolvedValue("cus_swerv_001");
  /*
   * Zero the funding confirmation waits for EVERY test in this file.
   *
   * `fundVirtualCard` now spends ~3.5s asking the card ledger whether a PROCESSING funding
   * landed. That is correct in front of a customer and pointless in a suite: without this, the
   * four `treats %s as INDETERMINATE` cases below alone added 14 seconds of sleeping, and one
   * more delay step would have pushed each of them past vitest's 5s default timeout — a
   * production timing constant silently becoming a test failure.
   *
   * The real schedule is asserted directly, from a copy captured at module load, in
   * `fundVirtualCard confirms a PROCESSING funding`. Zeroed here rather than branched on
   * NODE_ENV inside the adapter, so every test still executes the same loop production runs.
   */
  SwervAdapter.FUND_CONFIRM_DELAYS_MS = [0, 0, 0];
  adapter = new SwervAdapter();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  for (const k of [
    "SWERV_BUSINESS_ID",
    "SWERV_SECRET_KEY",
    "SWERV_BASE_URL",
    "SWERV_ALLOW_MONEY_MOVEMENT",
    "SWERV_USD_CARD_ISSUER",
    "SWERV_USD_CARD_TYPE",
    "SWERV_AMOUNT_UNIT",
  ]) {
    delete process.env[k];
  }
  vi.restoreAllMocks();
});

// ── Identity ─────────────────────────────────────────────────────────────────

describe("provider identity", () => {
  it("identifies itself as swerv", () => {
    expect(adapter.providerName).toBe("swerv");
  });
});

// ── Card issuance ────────────────────────────────────────────────────────────

describe("createVirtualCard", () => {
  it("sends the customer id, currency, issuer and type Swerv requires", async () => {
    request
      .mockResolvedValueOnce({ card_id: "card_new_1", message: "ok" })
      .mockResolvedValueOnce(swervCard({ id: "card_new_1" }));

    await adapter.createVirtualCard({
      userId: "user-1",
      currency: "USD",
      nameOnCard: "JANE DOE",
    });

    const [method, path, body] = request.mock.calls[0];
    expect(method).toBe("POST");
    expect(path).toBe("/cards");
    expect(body).toMatchObject({
      currency: "USD",
      customer_id: "cus_swerv_001",
      /*
       * MASTERCARD by default, because that is the programme PulsePay contracted. This asserted VISA,
       * which was Swerv's easiest combination rather than ours — so the default quietly requested a
       * brand we do not sell.
       *
       * LITE is DERIVED, not configured: USD Mastercard supports LITE and nothing else, so there is
       * nothing for an operator to set. Leaving it as a second independent variable is what made
       * `SWERV_USD_CARD_ISSUER=MASTERCARD` on its own fail with "does not support USD/MASTERCARD/DEFAULT".
       */
      issuer: "MASTERCARD",
      type: "LITE",
      name_on_card: "JANE DOE",
    });
  });

  it("sends the MINIMUM amount, because Swerv requires the field to be greater than zero", async () => {
    /*
     * This asserted `not.toHaveProperty("amount")`, on the reading that the field is optional and
     * that omitting it declined a risky 100× unit ambiguity. The field is not optional:
     *
     *     POST /cards { … no amount … } → 500 "Key: 'CreateCardInput.Amount' Error:Field validation
     *                                          for 'Amount' failed on the 'gt' tag"
     *     POST /cards { …, "amount": 0 } → the same
     *     POST /cards { …, "amount": 1 } → past validation
     *
     * — measured against the live sandbox. So omitting it did not decline anything; it made card
     * issuance impossible, which is the state an operator was staring at while the credentials were
     * correct all along.
     *
     * The minimum is what dissolves the ambiguity rather than gambling on it: `1` is either $1.00 or
     * $0.01, and that is the whole exposure. The 100× risk only existed because the value being sent
     * was the customer's real funding amount. Funding proper still goes through `fundVirtualCard`.
     */
    request
      .mockResolvedValueOnce({ card_id: "card_new_1" })
      .mockResolvedValueOnce(swervCard({ id: "card_new_1" }));

    await adapter.createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N" });

    const body = request.mock.calls[0][2] as Record<string, unknown>;
    expect(body).toHaveProperty("amount", 1);
  });

  it("never sends a customer-supplied figure in that field", async () => {
    /*
     * The property the old test was really protecting, stated directly. Whatever the caller asks for,
     * this field carries the minimum — so no reading of the unit can move a meaningful sum at
     * issuance. An explicit `fundingAmountUsd` is still refused outright, below.
     */
    request
      .mockResolvedValueOnce({ card_id: "card_new_2" })
      .mockResolvedValueOnce(swervCard({ id: "card_new_2" }));

    await adapter.createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N" });

    const body = request.mock.calls[0][2] as Record<string, unknown>;
    expect(body.amount).toBe(1);
    expect(body.amount).not.toBe(1000);
    expect(body.amount).not.toBe(10);
  });

  /*
   * ── Reversed: pre-funding at creation is now REFUSED ──────────────────────────
   *
   * This was:
   *
   *     it("sends the amount when pre-funding is explicitly requested", …)
   *       await adapter.createVirtualCard({ …, fundingAmountUsd: 10 });
   *       expect(request.mock.calls[0][2]).toMatchObject({ amount: 1000 });
   *
   * `amount: 1000` for a $10 pre-fund is MINOR units. Swerv documents that specific field as
   * the currency's MAJOR unit, in two independent places — the Create Card reference ("1000
   * means NGN 1,000, not 1,000 kobo") and the Card overview ("expressed in the currency's
   * major unit") — while the same overview calls Fund and Withdraw "the smallest currency
   * unit".
   *
   * That reads as a genuine per-endpoint rule, not a doc inconsistency, and Swerv's blanket
   * "smallest unit" confirmations were about the fund/withdraw amounts we actually send. So
   * the old assertion pinned one of two readings that differ by 100× on a path with NO
   * callers, and pinned the one their docs contradict.
   *
   * `routes.ts` issues with `{ userId, currency, nameOnCard }` and funds afterwards through
   * `fundVirtualCard`, whose unit is unambiguous. Declining costs nothing; guessing risks
   * moving $1,000 instead of $10 at issuance.
   */
  it("refuses to pre-fund at creation, rather than guess a 100x unit ambiguity", async () => {
    await expect(
      adapter.createVirtualCard({
        userId: "u",
        currency: "USD",
        nameOnCard: "N",
        fundingAmountUsd: 10,
      }),
    ).rejects.toThrow(/MAJOR unit/i);
  });

  it("refuses before calling the provider, so no card is created unfunded", async () => {
    /*
     * The ordering that matters. If the guard ran after `POST /cards`, a refused pre-fund
     * would leave a real card issued with a zero balance and an error at the call site — the
     * worst of both outcomes.
     */
    request.mockClear();
    await expect(
      adapter.createVirtualCard({
        userId: "u",
        currency: "USD",
        nameOnCard: "N",
        fundingAmountUsd: 10,
      }),
    ).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it("points the caller at fundVirtualCard instead of leaving them stuck", async () => {
    const err = await adapter
      .createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N", fundingAmountUsd: 10 })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("fundVirtualCard");
  });

  it("still issues normally when no pre-funding is requested", async () => {
    // The guard must be scoped to a caller-supplied figure only — ordinary issuance is untouched.
    request
      .mockResolvedValueOnce({ card_id: "card_new_1" })
      .mockResolvedValueOnce(swervCard({ id: "card_new_1" }));

    const card = await adapter.createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N" });

    expect(card.cardId).toBe("card_new_1");
    /*
     * `amount` IS present, and must be: Swerv validates it with `gt`, so a card cannot be issued
     * without it. It carries the minimum rather than anything the caller asked for — see the two
     * tests above. This assertion used to be `not.toHaveProperty("amount")`, which described a field
     * we believed optional and which in fact made every issuance fail.
     */
    expect(request.mock.calls[0][2]).toHaveProperty("amount", 1);
  });

  it("refuses to pre-fund when money movement is switched off", async () => {
    /*
     * Kept, but it no longer proves what it used to.
     *
     * This asserted `UnsupportedOperationError` from `assertMoneyMovementAllowed` — the
     * SWERV_ALLOW_MONEY_MOVEMENT kill switch was the thing that closed the pre-funding path.
     * The unit-ambiguity guard now refuses it BEFORE that check, so a ValidationError arrives
     * first and the kill switch is no longer reachable here.
     *
     * Worth keeping rather than deleting: the property that matters to a reader is "the switch
     * being off cannot result in money moving at issuance", and that still holds — more
     * strongly, since the path is now closed whatever the switch says. Asserting the specific
     * error class would just pin which guard happens to be first.
     */
    process.env.SWERV_ALLOW_MONEY_MOVEMENT = "false";
    await expect(
      adapter.createVirtualCard({
        userId: "u",
        currency: "USD",
        nameOnCard: "N",
        fundingAmountUsd: 10,
      }),
    ).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it("reads the card back so the caller gets populated details", async () => {
    request
      .mockResolvedValueOnce({ card_id: "card_new_1" })
      .mockResolvedValueOnce(swervCard({ id: "card_new_1" }));

    const card = await adapter.createVirtualCard({
      userId: "u",
      currency: "USD",
      nameOnCard: "JANE DOE",
    });

    expect(request.mock.calls[1][0]).toBe("GET");
    expect(request.mock.calls[1][1]).toBe("/cards/card_new_1");
    expect(card.cardId).toBe("card_new_1");
    expect(card.status).toBe("active");
  });

  it("returns a pending card rather than throwing when the read-back fails", async () => {
    // The card exists at Swerv now. Throwing here would discard its id and orphan
    // a real payment instrument.
    request
      .mockResolvedValueOnce({ card_id: "card_new_1" })
      .mockRejectedValueOnce(new Error("not ready yet"));

    const card = await adapter.createVirtualCard({
      userId: "u",
      currency: "USD",
      nameOnCard: "JANE DOE",
    });

    expect(card.cardId).toBe("card_new_1");
    expect(card.status).toBe("pending");
    expect(card.maskedNumber).toBe("•••• •••• •••• ••••");
    expect(card.isMock).toBe(false);
  });

  it("fabricates nothing on the pending path", async () => {
    request
      .mockResolvedValueOnce({ card_id: "card_new_1" })
      .mockRejectedValueOnce(new Error("not ready"));

    const card = await adapter.createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N" });

    expect(card.fullCardNumber).toBeUndefined();
    expect(card.cvv).toBeUndefined();
    expect(card.expiryMonth).toBe("");
    expect(card.balance).toBe(0);
  });

  it("fails clearly when the user has no Swerv customer id", async () => {
    getProviderCustomerId.mockResolvedValue(null);

    await expect(
      adapter.createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N" }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(request).not.toHaveBeenCalled();
  });

  it("names the missing precondition rather than letting Swerv reject it", async () => {
    getProviderCustomerId.mockResolvedValue(null);
    await expect(
      adapter.createVirtualCard({ userId: "user-42", currency: "USD", nameOnCard: "N" }),
    ).rejects.toThrow(/customer/i);
  });

  it("throws when Swerv returns no card_id", async () => {
    request.mockResolvedValueOnce({ message: "queued" });
    await expect(
      adapter.createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N" }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("currency / issuer / type validation", () => {
  /*
   * ── Reversed twice, and the history is the point ─────────────────────────────
   *
   * Originally this asserted NGN was ISSUED as VERVE/DEFAULT. That was then reversed to assert
   * NGN was REFUSED, because Swerv's API offering a naira product is a different fact from
   * PulsePay having bought one, and `PROVIDER_CARD_ISSUING_NGN` accepts `swerv` — so one
   * mistyped env var was the whole distance between "naira cards go elsewhere" and "we just
   * issued a Verve card we cannot support".
   *
   * On 2026-09-07 Swerv became PulsePay's naira card provider on that Verve product, at ₦2,500.
   * So the assertion returns to VERVE/DEFAULT — but the guard it was protecting is NOT deleted,
   * because the reasoning never depended on NGN specifically. It is now asserted against a
   * currency PulsePay has not contracted, which is what `CONTRACTED_CURRENCIES` is actually for.
   */
  it("uses VERVE/DEFAULT for NGN, the only combination Swerv accepts for naira", async () => {
    request
      .mockResolvedValueOnce({ card_id: "card_ngn" })
      .mockResolvedValueOnce(swervCard({ id: "card_ngn", currency: "NGN", issuer: "Verve" }));

    await adapter.createVirtualCard({ userId: "u", currency: "NGN", nameOnCard: "N" });

    // Nothing to choose and nothing to configure: NGN has exactly one legal pair, so
    // `resolveCardProduct` returns it directly rather than reading the USD settings.
    expect(request.mock.calls[0][2]).toMatchObject({ issuer: "VERVE", type: "DEFAULT" });
  });

  it("ignores the USD issuer settings when issuing naira", async () => {
    /*
     * A naira card must not be reachable by the USD configuration. If `SWERV_USD_CARD_ISSUER`
     * leaked into the NGN branch, setting Mastercard for dollars would ask Swerv for a
     * Mastercard naira card — which they reject, and which the customer would see as an outage.
     */
    process.env.SWERV_USD_CARD_ISSUER = "MASTERCARD";
    process.env.SWERV_USD_CARD_TYPE = "LITE";
    request
      .mockResolvedValueOnce({ card_id: "card_ngn2" })
      .mockResolvedValueOnce(swervCard({ id: "card_ngn2", currency: "NGN", issuer: "Verve" }));

    await adapter.createVirtualCard({ userId: "u", currency: "NGN", nameOnCard: "N" });

    expect(request.mock.calls[0][2]).toMatchObject({ issuer: "VERVE", type: "DEFAULT" });
  });

  it("still refuses a currency PulsePay has not contracted", async () => {
    // The guard survives the NGN contract. GBP is not in CONTRACTED_CURRENCIES.
    await expect(
      adapter.createVirtualCard({ userId: "u", currency: "GBP", nameOnCard: "N" }),
    ).rejects.toThrow(/USD, NGN cards only/i);
  });

  it("refuses an uncontracted currency before touching the provider at all", async () => {
    /*
     * The guard sits ahead of the customer lookup on purpose. If it ran later, a misrouted
     * request could leave a Swerv customer record behind for a card that was never issued —
     * which reads, on their dashboard, like a half-finished integration.
     */
    request.mockClear();
    await expect(
      adapter.createVirtualCard({ userId: "u", currency: "GBP", nameOnCard: "N" }),
    ).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it("says it is a commercial limit, not a provider limitation", async () => {
    /*
     * The failure mode this wording prevents: an operator reads "Swerv does not support this",
     * believes the provider is incapable, and goes looking for another issuer when the real
     * problem is that nobody has signed for the product.
     */
    const outcome = await adapter
      .createVirtualCard({ userId: "u", currency: "GBP", nameOnCard: "N" })
      .then(
        () => null,
        (e: unknown) => e,
      );

    // Narrowed rather than cast: if the call ever RESOLVES, this fails on the type guard
    // instead of throwing an unhelpful "cannot read property of null" three lines later.
    expect(outcome, "createVirtualCard resolved for GBP — it must reject").toBeInstanceOf(Error);
    const message = (outcome as Error).message;

    expect(message).toMatch(/no commercial agreement/i);
    expect(message).toContain("CONTRACTED_CURRENCIES");
    // It must NOT claim Swerv is incapable of the product.
    expect(message).toMatch(/may well offer it/i);
  });

  it("still records NGN/VERVE as something Swerv itself offers", async () => {
    /*
     * Guards the distinction rather than the behaviour. If someone "cleans up" by deleting
     * the NGN entry from SUPPORTED_COMBINATIONS, the codebase loses the fact that this is a
     * scope decision and starts implying Swerv cannot issue naira cards.
     */
    const src = readFileSync(
      join(__dirname, "..", "..", "SwervAdapter.ts"),
      "utf8",
    );
    expect(src).toMatch(/NGN:\s*\{\s*VERVE/);
    expect(src).toContain("CONTRACTED_CURRENCIES");
  });

  it("rejects MASTERCARD/DEFAULT, which Swerv does not offer", async () => {
    // Swerv supports USD+MASTERCARD only as LITE.
    process.env.SWERV_USD_CARD_ISSUER = "MASTERCARD";
    process.env.SWERV_USD_CARD_TYPE = "DEFAULT";

    await expect(
      adapter.createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N" }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(request).not.toHaveBeenCalled();
  });

  it("accepts LITE, which Swerv supports for USD on both networks", async () => {
    // Swerv confirmed Visa AND Mastercard for the USD programme (2026-08-31), and the
    // Create Card page documents Mastercard USD as LITE — so LITE must work.
    process.env.SWERV_USD_CARD_ISSUER = "VISA";
    process.env.SWERV_USD_CARD_TYPE = "LITE";
    request
      .mockResolvedValueOnce({ card_id: "card_lite" })
      .mockResolvedValueOnce(swervCard({ id: "card_lite", type: "LITE" }));

    await adapter.createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N" });

    // VISA has three legal types, so an explicit choice is honoured rather than derived.
    expect(request.mock.calls[0][2]).toMatchObject({ issuer: "VISA", type: "LITE" });
  });

  it("accepts MASTERCARD with LITE, the combination Swerv documents for USD", async () => {
    process.env.SWERV_USD_CARD_ISSUER = "MASTERCARD";
    process.env.SWERV_USD_CARD_TYPE = "LITE";
    request
      .mockResolvedValueOnce({ card_id: "card_mc" })
      .mockResolvedValueOnce(swervCard({ id: "card_mc", issuer: "MASTERCARD", type: "LITE" }));

    await adapter.createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N" });

    expect(request.mock.calls[0][2]).toMatchObject({ issuer: "MASTERCARD", type: "LITE" });
  });

  it("explains that COOPERATE needs company data", async () => {
    // COOPERATE is legal on VISA only; on MASTERCARD the pairing check refuses it first.
    process.env.SWERV_USD_CARD_ISSUER = "VISA";
    process.env.SWERV_USD_CARD_TYPE = "COOPERATE";
    await expect(
      adapter.createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N" }),
    ).rejects.toThrow(/rc_number|company/i);
  });

  it("refuses a currency Swerv does not issue", async () => {
    await expect(
      adapter.createVirtualCard({ userId: "u", currency: "GBP", nameOnCard: "N" }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

// ── Card retrieval and mapping ───────────────────────────────────────────────

describe("getVirtualCard mapping", () => {
  it("maps Swerv's `issuer` onto PulsePay's `cardType`", async () => {
    // Swerv calls the scheme `issuer`; PulsePay calls it `cardType`.
    request.mockResolvedValueOnce(swervCard({ issuer: "MASTERCARD" }));
    const card = await adapter.getVirtualCard("card_123456789");
    expect(card.cardType).toBe("MASTERCARD");
  });

  it("reports a frozen card as frozen even though Swerv says status ACTIVE", async () => {
    request.mockResolvedValueOnce(swervCard({ status: "ACTIVE", freeze: true }));
    const card = await adapter.getVirtualCard("card_123456789");
    expect(card.status).toBe("frozen");
  });

  it("decrypts the AES envelope to supply the PAN and CVV", async () => {
    request.mockResolvedValueOnce(
      swervCard({
        encrypted_details: encryptAsSwerv({ card_number: PAN, cvv: CVV, expiry: "09/29" }),
        masked_pan: undefined,
      }),
    );

    const card = await adapter.getVirtualCard("card_123456789");

    expect(card.fullCardNumber).toBe(PAN);
    expect(card.cvv).toBe(CVV);
    expect(card.expiryMonth).toBe("09");
    expect(card.expiryYear).toBe("2029");
    expect(card.maskedNumber).toBe("•••• •••• •••• 5678");
  });

  it("falls back to the plaintext fields when there is no envelope", async () => {
    request.mockResolvedValueOnce(swervCard({ card_number: PAN, cvv: CVV }));
    const card = await adapter.getVirtualCard("card_123456789");
    expect(card.fullCardNumber).toBe(PAN);
    expect(card.cvv).toBe(CVV);
  });

  it("still returns status and balance when the envelope cannot be decrypted", async () => {
    // Degrading to "details unavailable" is right; making the card vanish from the
    // customer's list is not.
    request.mockResolvedValueOnce(
      swervCard({ encrypted_details: "bm90LXZhbGlkLWNpcGhlcnRleHQ=", balance: 4200 }),
    );

    const card = await adapter.getVirtualCard("card_123456789");

    expect(card.status).toBe("active");
    expect(card.balance).toBe(42);
    expect(card.fullCardNumber).toBeUndefined();
  });

  it("reports an unrecognised status as pending, never as active", async () => {
    request.mockResolvedValueOnce(swervCard({ status: "WOBBLE", freeze: false }));
    const card = await adapter.getVirtualCard("card_123456789");
    expect(card.status).toBe("pending");
  });

  it("converts the balance from the smallest currency unit", async () => {
    request.mockResolvedValueOnce(swervCard({ balance: 2500 }));
    const card = await adapter.getVirtualCard("card_123456789");
    expect(card.balance).toBe(25);
  });

  it("honours the major-unit override when reading a balance", async () => {
    process.env.SWERV_AMOUNT_UNIT = "major";
    request.mockResolvedValueOnce(swervCard({ balance: 25 }));
    expect((await adapter.getVirtualCard("card_123456789")).balance).toBe(25);
  });

  it("never claims a Swerv card is a mock", async () => {
    request.mockResolvedValueOnce(swervCard());
    expect((await adapter.getVirtualCard("card_123456789")).isMock).toBe(false);
  });

  it("raises NotFoundError when Swerv returns nothing usable", async () => {
    request.mockResolvedValueOnce({});
    await expect(adapter.getVirtualCard("card_missing")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("URL-encodes the card id", async () => {
    request.mockResolvedValueOnce(swervCard({ id: "card/with slash" }));
    await adapter.getVirtualCard("card/with slash");
    expect(request.mock.calls[0][1]).toBe("/cards/card%2Fwith%20slash");
  });
});

// ── Lifecycle ────────────────────────────────────────────────────────────────

describe("freeze / unfreeze / terminate", () => {
  it.each([
    ["freezeVirtualCard", "freeze", "frozen"],
    ["unfreezeVirtualCard", "unfreeze", "active"],
  ])("%s posts to /%s and reports %s", async (method, path, status) => {
    request.mockResolvedValueOnce({ message: "ok" });

    const result = await (adapter as unknown as Record<string, (id: string) => Promise<{ status: string }>>)[
      method
    ]("card_1");

    expect(request).toHaveBeenCalledWith("POST", `/cards/card_1/${path}`);
    expect(result.status).toBe(status);
  });

  it("terminateVirtualCard posts to /terminate", async () => {
    request.mockResolvedValueOnce({ message: "ok" });
    await adapter.terminateVirtualCard("card_1");
    expect(request).toHaveBeenCalledWith("POST", "/cards/card_1/terminate");
  });

  it("surfaces a provider refusal as a PaymentError rather than swallowing it", async () => {
    const { SwervApiError } = await import("../SwervClient.js");
    request.mockRejectedValueOnce(
      new SwervApiError({ message: "card already terminated", status: 400, operation: "POST /cards/c/freeze" }),
    );
    await expect(adapter.freezeVirtualCard("card_1")).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("setCardPin", () => {
  it("PATCHes the PIN for a Verve card", async () => {
    request.mockResolvedValueOnce({ message: "ok" });
    await adapter.setCardPin("card_1", "1234");
    expect(request).toHaveBeenCalledWith("PATCH", "/cards/card_1/pin", { pin: "1234" });
  });

  it.each(["123", "12345", "abcd", "", "12 4"])("rejects %o before calling Swerv", async (pin) => {
    await expect(adapter.setCardPin("card_1", pin)).rejects.toBeInstanceOf(ValidationError);
    expect(request).not.toHaveBeenCalled();
  });
});

// ── Transactions ─────────────────────────────────────────────────────────────

describe("getCardTransactions", () => {
  it("maps the provider's transaction shape onto the DTO", async () => {
    request.mockResolvedValueOnce([
      {
        id: "txn_1",
        reference: "ref_1",
        amount: 1250,
        currency: "USD",
        type: "DEBIT",
        category: "Transaction",
        status: "APPROVED",
        merchant_name: "Google Inc",
        created_at: "2026-08-31T10:00:00Z",
        description: "Google Cloud",
      },
    ]);

    const [txn] = await adapter.getCardTransactions("card_1");

    expect(txn).toEqual({
      id: "txn_1",
      type: "DEBIT",
      amount: 12.5,
      currency: "USD",
      description: "Google Cloud",
      merchantName: "Google Inc",
      date: "2026-08-31T10:00:00Z",
      status: "SUCCESS",
      /*
       * ── AND SO IS THE REFERENCE, for the same reason one layer along ───────────
       *
       * `reference` was dropped here too, and dropping it quietly disarmed a check that already
       * existed: `fundingReconciler`'s `verifyWithIssuer` matches a funding against
       * `[t.id, t.providerRef, t.reference]`, and two of those three were never present on the
       * object it was handed. So reconciliation could only ever match by `id`, and a ledger row
       * keyed by reference read as NOT_FOUND — the verdict that starts a refund conversation
       * about money that had in fact moved.
       *
       * Distinct from `id`, which falls back to `reference` only when there is no id. This is the
       * reference in its own right, present even on a row that has both.
       */
      reference: "ref_1",
      /*
       * ── CARRIED THROUGH, NOT FOLDED AWAY ──────────────────────────────────────
       *
       * `category` used to be dropped here. It was mapped into `type` (which is only DEBIT/CREDIT) and
       * used as the third fallback for `description`, so nothing downstream could tell a WITHDRAW from
       * ordinary card spend.
       *
       * That had a cost. `cards/withdrawalReconciler.ts` reads this ledger to settle withdrawals the
       * provider's webhook never confirmed, and with no category it could only match on the provider's
       * transaction id. When that id is absent — the withdraw response carried no `transaction.id` —
       * the reconciler had no safe move: matching a bare DEBIT by amount would credit a customer for
       * money they SPENT. So the withdrawal was parked for a human indefinitely, card debited and
       * wallet uncredited, by the very job that exists to prevent that.
       *
       * `"Transaction"` here is Swerv's label for ordinary spend, and this row is a Google purchase —
       * so this assertion also pins the value the reconciler must REFUSE to settle a withdrawal from.
       */
      category: "Transaction",
      /*
       * ── THE TRANSACTION ID, ALONE ─────────────────────────────────────────────
       *
       * Added to this exhaustive shape because a new identity field must be impossible to add
       * without this assertion being read.
       *
       * `id` above keeps its long-standing `t.id ?? t.reference ?? ""` behaviour, and that fallback is
       * exactly why this field had to exist. `cards/fundingReconciler.ts` states that "a reference,
       * providerRef, amount, or time window never enters this decision" — but it compared against
       * `id`, so on a row with no transaction id it was comparing against a REFERENCE and could not
       * tell. This field is filled from the provider's transaction id and from nothing else, so that
       * claim is now true.
       */
      providerTransactionId: "txn_1",
    });
  });

  it("gives the transaction id ALONE, never falling back to the reference", async () => {
    /*
     * The reference-only ledger row. `id` still carries the reference, for display and for callers
     * that predate the dedicated field — but the field a money decision reads says null, which means
     * "this row can prove no identity". A reference is not unique to one issuer event, so a funding
     * settled against one would be settled against possibly the wrong movement.
     */
    request.mockResolvedValueOnce([
      { reference: "ref_only", amount: 100, currency: "USD", status: "APPROVED" },
    ]);

    const [txn] = await adapter.getCardTransactions("card_1");

    expect(txn.id).toBe("ref_only");
    expect(txn.reference).toBe("ref_only");
    expect(txn.providerTransactionId).toBeNull();
  });

  it("keeps a NUMERIC transaction id as its digits rather than dropping it", async () => {
    /*
     * Swerv's id is documented as a string, but JSON says whatever the issuer sends. A numeric id used
     * to be neither equal nor different in the reconciler's comparison — the entry became invisible,
     * the funding read as absent from issuer history, and past the grace window absence becomes
     * FLAG_FOR_REFUND. A funding that settled, queued for a naira refund, because of a wire type.
     */
    request.mockResolvedValueOnce([
      { id: 918273, amount: 100, currency: "USD", status: "APPROVED" } as any,
    ]);

    const [txn] = await adapter.getCardTransactions("card_1");

    expect(txn.providerTransactionId).toBe("918273");
  });

  it("carries a WITHDRAW category through, which is what lets a lost settlement be recovered", async () => {
    /*
     * The counterpart to the Google purchase above, and the case the reconciler depends on. Asserted
     * separately because the row that must be credited and the row that must never be credited differ
     * in exactly one field, and a test that only covered one of them would not notice the field going
     * missing again.
     */
    request.mockResolvedValueOnce([
      {
        id: "txn_w",
        amount: 100,
        currency: "USD",
        type: "DEBIT",
        category: "WITHDRAW",
        status: "APPROVED",
        created_at: "2026-09-09T10:00:00Z",
      },
    ]);

    const [txn] = await adapter.getCardTransactions("card_1");

    expect(txn.category).toBe("WITHDRAW");
    expect(txn.status).toBe("SUCCESS");
    expect(txn.amount).toBe(1);
  });

  it("leaves the category null when the provider does not classify a transaction", async () => {
    /*
     * Absent must stay absent rather than becoming a plausible default. The reconciler reads a missing
     * category as "cannot tell" and refuses to settle from it — which is the safe direction, and only
     * works if nothing invents a value here.
     */
    request.mockResolvedValueOnce([
      { id: "txn_x", amount: 100, currency: "USD", type: "DEBIT", status: "APPROVED" },
    ]);

    const [txn] = await adapter.getCardTransactions("card_1");

    expect(txn.category).toBeNull();
  });

  it("records Swerv's REVERSE as REVERSED", async () => {
    request.mockResolvedValueOnce([{ id: "t", amount: 100, currency: "USD", status: "REVERSE" }]);
    expect((await adapter.getCardTransactions("card_1"))[0].status).toBe("REVERSED");
  });

  it("keeps DECLINED distinct from FAILED", async () => {
    request.mockResolvedValueOnce([
      { id: "a", amount: 100, currency: "USD", status: "DECLINED" },
      { id: "b", amount: 100, currency: "USD", status: "FAILED" },
    ]);
    const txns = await adapter.getCardTransactions("card_1");
    expect(txns[0].status).toBe("DECLINED");
    expect(txns[1].status).toBe("FAILED");
  });

  it("treats a FUNDING row as a credit to the card", async () => {
    request.mockResolvedValueOnce([
      { id: "t", amount: 5000, currency: "USD", type: "DEBIT", category: "FUNDING", status: "COMPLETED" },
    ]);
    expect((await adapter.getCardTransactions("card_1"))[0].type).toBe("CREDIT");
  });

  it("paginates explicitly rather than relying on the provider's default", async () => {
    request.mockResolvedValueOnce([]);
    await adapter.getCardTransactions("card_1");
    expect(request.mock.calls[0][3]).toMatchObject({ query: { page: 1, limit: 50 } });
  });

  it("returns an empty list when the provider sends a non-array", async () => {
    request.mockResolvedValueOnce({ message: "no transactions" });
    expect(await adapter.getCardTransactions("card_1")).toEqual([]);
  });
});

// ── Customers ────────────────────────────────────────────────────────────────

describe("createCustomer", () => {
  it("creates the customer and then submits tier-1 KYC, because Swerv splits them", async () => {
    request
      .mockResolvedValueOnce({ id: "cus_1", first_name: "Jane", last_name: "Doe", email: "j@d.co", status: "ACTIVE" })
      .mockResolvedValueOnce({ message: "ok" });

    const customer = await adapter.createCustomer({
      firstName: "Jane",
      lastName: "Doe",
      email: "j@d.co",
      bvn: "22222222222",
      dateOfBirth: "1994-04-12",
      phone: "08012345678",
    });

    expect(request.mock.calls[0][1]).toBe("/customers");
    expect(request.mock.calls[0][2]).toMatchObject({ firstname: "Jane", lastname: "Doe", email: "j@d.co" });
    // POST /customers has no BVN field at all — identity goes in the second call.
    expect(request.mock.calls[0][2]).not.toHaveProperty("bvn");

    expect(request.mock.calls[1][1]).toBe("/customers/cus_1/kyc");
    expect(request.mock.calls[1][2]).toMatchObject({
      tier: "1",
      information: { bvn: "22222222222", date_of_birth: "1994-04-12", phone_number: "08012345678" },
    });

    expect(customer.customerId).toBe("cus_1");
    expect(customer.status).toBe("ACTIVE");
  });

  it("keeps the customer id when the KYC leg fails, so a retry does not duplicate", async () => {
    // The customer exists at Swerv now. Throwing would lose the id and the next
    // attempt would create a second customer.
    request
      .mockResolvedValueOnce({ id: "cus_1", status: "ACTIVE" })
      .mockRejectedValueOnce(new Error("kyc rejected"));

    const customer = await adapter.createCustomer({
      firstName: "Jane",
      lastName: "Doe",
      email: "j@d.co",
      bvn: "22222222222",
      dateOfBirth: "1994-04-12",
      phone: "08012345678",
    });

    expect(customer.customerId).toBe("cus_1");
    expect(customer.status).toBe("PENDING");
  });

  it("never logs the BVN", async () => {
    const errorSpy = vi.spyOn(console, "error");
    request
      .mockResolvedValueOnce({ id: "cus_1", status: "ACTIVE" })
      .mockRejectedValueOnce(new Error("kyc rejected"));

    await adapter.createCustomer({
      firstName: "Jane",
      lastName: "Doe",
      email: "j@d.co",
      bvn: "22222222222",
      dateOfBirth: "1994-04-12",
      phone: "08012345678",
    });

    const logged = errorSpy.mock.calls.flat().join(" ");
    expect(logged).not.toContain("22222222222");
  });

  it("throws when Swerv returns no customer id", async () => {
    request.mockResolvedValueOnce({ message: "queued" });
    await expect(
      adapter.createCustomer({
        firstName: "J", lastName: "D", email: "j@d.co",
        bvn: "1", dateOfBirth: "1990-01-01", phone: "080",
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("verifyCustomerAddress", () => {
  it("submits the address through the KYC endpoint and re-reads the customer", async () => {
    request
      .mockResolvedValueOnce({ message: "ok" })
      .mockResolvedValueOnce({ id: "cus_1", status: "APPROVED", first_name: "Jane" });

    const customer = await adapter.verifyCustomerAddress({
      customerId: "cus_1",
      address: "12 Admiralty Way",
      city: "Lagos",
      state: "Lagos",
      documentType: "NIN",
      documentUrl: "https://example.com/doc.jpg",
    });

    expect(request.mock.calls[0][1]).toBe("/customers/cus_1/kyc");
    expect(request.mock.calls[0][2]).toMatchObject({
      information: { address: "12 Admiralty Way", city: "Lagos", state: "Lagos", country: "NG" },
      document: { document: "https://example.com/doc.jpg", document_type: "NIN" },
    });
    // Status is Swerv's opinion, read back, not our assumption that it worked.
    expect(customer.status).toBe("APPROVED");
  });
});

describe("submitCustomerKyc sends the identity document", () => {
  /** A profile with everything Swerv's validator requires. */
  const full = {
    tier: 2,
    firstName: "Ada",
    lastName: "Obi",
    email: "ada@example.com",
    phone: "08031234567",
    dateOfBirth: "1995-04-12",
    bvn: "22222222222",
    documentType: "NIN",
    documentNumber: "12345678901",
    country: "NG",
    address: { street: "12 Awolowo Road", city: "Ikoyi", state: "Lagos", postalCode: "101233" },
  } as never;

  it("nests the document as { type, number } inside information", async () => {
    /*
     * The shape, established by walking the alternatives against the live sandbox: a bare string, a
     * flat `document_type`/`document_number`, a top-level `document`, a `tier2` block and
     * `identity_type`/`identity_number` were all tried. This is the one that returned
     * "Customer kyc submitted successfully" and moved the customer to APPROVED / tier TWO.
     */
    request
      .mockResolvedValueOnce({ message: "Customer kyc submitted successfully" })
      .mockResolvedValueOnce({ id: "cus_1", status: "APPROVED", tier: "TWO" });

    await adapter.submitCustomerKyc({ customerId: "cus_1", profile: full });

    expect(request.mock.calls[0][1]).toBe("/customers/cus_1/kyc");
    expect(request.mock.calls[0][2]).toMatchObject({
      tier: "FULL",
      information: {
        bvn: "22222222222",
        postal_code: "101233",
        document: { type: "NIN", number: "12345678901" },
      },
    });
  });

  it("does not use any of the flatter spellings that were rejected", async () => {
    request
      .mockResolvedValueOnce({ message: "ok" })
      .mockResolvedValueOnce({ id: "cus_1", status: "APPROVED" });

    await adapter.submitCustomerKyc({ customerId: "cus_1", profile: full });
    const body = request.mock.calls[0][2] as Record<string, unknown>;
    const info = body.information as Record<string, unknown>;

    expect(info.document_type).toBeUndefined();
    expect(info.document_number).toBeUndefined();
    expect(info.identity_type).toBeUndefined();
    expect(body.tier2).toBeUndefined();
    // `document` beside `information` is the shape `verifyCustomerAddress` uses; not this call.
    expect(typeof info.document).toBe("object");
  });

  it("sends no document at all for a tier-1 profile, which has none", async () => {
    /*
     * The regression this prevents, caught in production within minutes of shipping the requirement
     * unconditionally: `buildVerifiedProfile` attaches the document only at tier 2 and above, because
     * tier 1 is BVN-only and no ID has been verified yet. Demanding it at tier 1 refused a submission
     * for lacking something that legitimately does not exist, replacing a provider error with ours.
     */
    request
      .mockResolvedValueOnce({ message: "ok" })
      .mockResolvedValueOnce({ id: "cus_1", status: "PENDING" });

    await adapter.submitCustomerKyc({
      customerId: "cus_1",
      profile: { ...(full as object), tier: 1, documentType: undefined, documentNumber: undefined } as never,
    });

    const info = (request.mock.calls[0][2] as { information: Record<string, unknown> }).information;
    // Absent, not an empty object: `{}` is a different claim from "no document".
    expect(info.document).toBeUndefined();
    expect(info.bvn).toBe("22222222222");
  });

  it.each([["documentType"], ["documentNumber"]])(
    "refuses rather than sending a blank when %s is missing at tier 2",
    async (field) => {
      /*
       * The requirement is invisible from the outside: submitting `tier: "FULL"` with no document to
       * a customer created by a bare `POST /customers` is ACCEPTED, while the identical body to a
       * customer who already holds tier-1 KYC is rejected with
       * `CustomerKycInput.Tier2.Document ... 'required'`. Every customer PulsePay registers is in the
       * second state, because `createCustomer` submits tier 1 inline — so a probe can pass while
       * production fails, which is exactly what happened.
       *
       * Refused rather than blanked: a blank accepted by the provider records an identity check
       * against data nobody verified.
       */
      request.mockClear();
      await expect(
        adapter.submitCustomerKyc({
          customerId: "cus_1",
          profile: { ...(full as object), [field]: undefined } as never,
        }),
      ).rejects.toThrow(new RegExp(field));
      expect(request).not.toHaveBeenCalled();
    },
  );
});

describe("customer status mapping", () => {
  it.each([
    ["ACTIVE", "ACTIVE"],
    ["APPROVED", "APPROVED"],
    ["verified", "APPROVED"],
    ["FAILED", "FAILED"],
    ["rejected", "FAILED"],
  ])("maps %o to %o", async (raw, expected) => {
    request.mockResolvedValueOnce({ id: "cus_1", status: raw });
    expect((await adapter.getCustomer("cus_1")).status).toBe(expected);
  });

  it("maps a blacklisted customer to FAILED whatever the status says", async () => {
    request.mockResolvedValueOnce({ id: "cus_1", status: "ACTIVE", is_blacklisted: true });
    expect((await adapter.getCustomer("cus_1")).status).toBe("FAILED");
  });

  it("maps an unknown or absent status to PENDING, not to eligible", async () => {
    request.mockResolvedValueOnce({ id: "cus_1", status: "WOBBLE" });
    expect((await adapter.getCustomer("cus_1")).status).toBe("PENDING");
    request.mockResolvedValueOnce({ id: "cus_1" });
    expect((await adapter.getCustomer("cus_1")).status).toBe("PENDING");
  });
});

// ── The money-movement gate ──────────────────────────────────────────────────

describe("fund and withdraw", () => {
  /**
   * A settled fund response, as Swerv actually answers.
   *
   * The mocks here used to return `{ message: "ok" }` for fund — and that is precisely what hid
   * the defect. `fundVirtualCard` discarded the response, so a body with no transaction and no
   * status passed as a completed funding, and the tests agreed with it. Swerv confirmed on
   * 2026-09-01 that fund answers `COMPLETED` with a transaction object, so the fixture has to
   * carry one or it is not testing the contract.
   */
  const fundCompleted = (over: Record<string, unknown> = {}) => ({
    message: "ok",
    transaction: {
      id: "txn_fund_001",
      reference: "SWV-FUND-001",
      status: "COMPLETED",
      category: "funding",
      type: "CREDIT",
      ...over,
    },
  });

  /*
   * Money movement now defaults ON. The gate existed while PulsePay's ledger, FX and
   * fee rules for a Swerv card were undefined; those arrived on 2026-08-31 (see
   * cards/fx.ts and cards/fees.ts), so refusing to fund a card is no longer the safe
   * option — it is just a broken card. The flag remains as a kill switch.
   */
  it("funds through Swerv in the smallest currency unit", async () => {
    // Swerv confirmed minor units: $10.00 goes on the wire as 1000.
    request.mockResolvedValueOnce(fundCompleted()).mockResolvedValueOnce(swervCard());
    await adapter.fundVirtualCard("card_123456789", 10, "USD");
    expect(request).toHaveBeenCalledWith("POST", "/cards/card_123456789/fund", { amount: 1000 });
  });

  it("withdraws through Swerv in the smallest currency unit", async () => {
    request.mockResolvedValueOnce({ message: "ok" }).mockResolvedValueOnce(swervCard());
    await adapter.withdrawFromVirtualCard("card_123456789", 10, "USD");
    expect(request).toHaveBeenCalledWith("POST", "/cards/card_123456789/withdraw", { amount: 1000 });
  });

  it("contains no FX logic — it is handed a USD figure and only changes the unit", async () => {
    // The NGN<->USD conversion belongs to cards/fx.ts, which reads the admin-configured
    // rate and fee. An adapter that converted currency would be a second rate authority.
    // Changing the UNIT of a USD figure is not that.
    request.mockResolvedValueOnce(fundCompleted()).mockResolvedValueOnce(swervCard());
    await adapter.fundVirtualCard("card_123456789", 12.34, "USD");
    expect(request).toHaveBeenCalledWith("POST", "/cards/card_123456789/fund", { amount: 1234 });
  });

  it("honours the major-unit override", async () => {
    process.env.SWERV_AMOUNT_UNIT = "major";
    request.mockResolvedValueOnce({ message: "ok" }).mockResolvedValueOnce(swervCard());
    await adapter.withdrawFromVirtualCard("card_123456789", 10, "USD");
    expect(request).toHaveBeenCalledWith("POST", "/cards/card_123456789/withdraw", { amount: 10 });
  });

  it("can be switched off without a deploy", async () => {
    // The kill switch: an FX misconfiguration or a mid-migration issuer change are both
    // situations where an operator wants funding stopped in seconds.
    process.env.SWERV_ALLOW_MONEY_MOVEMENT = "false";
    await expect(adapter.fundVirtualCard("card_1", 10, "USD")).rejects.toBeInstanceOf(
      UnsupportedOperationError,
    );
    await expect(adapter.withdrawFromVirtualCard("card_1", 10, "USD")).rejects.toBeInstanceOf(
      UnsupportedOperationError,
    );
    expect(request).not.toHaveBeenCalled();
  });

  it.each(["true", "TRUE", "1", "yes", ""])(
    "stays enabled for the value %o — only an explicit \"false\" disables it",
    async (value) => {
      process.env.SWERV_ALLOW_MONEY_MOVEMENT = value;
      request.mockResolvedValueOnce(fundCompleted()).mockResolvedValueOnce(swervCard());
      await adapter.fundVirtualCard("card_123456789", 1, "USD");
      expect(request).toHaveBeenCalled();
    },
  );

  // ── Swerv's confirmed synchronous funding ──────────────────────────────────

  it("returns the issuer's transaction id on a COMPLETED funding", async () => {
    /*
     * The id is what stops the FUNDING webhook crediting the same funding twice — the route
     * stores it as `provider_ref`. Before this the response was discarded, so there was no id
     * and no way to tell the synchronous credit and the webhook apart.
     */
    request.mockResolvedValueOnce(fundCompleted()).mockResolvedValueOnce(swervCard());
    const receipt = await adapter.fundVirtualCard("card_123456789", 10, "USD");
    expect(receipt.providerTransactionId).toBe("txn_fund_001");
    expect(receipt.providerReference).toBe("SWV-FUND-001");
    expect(receipt.providerStatus).toBe("COMPLETED");
    expect(receipt.card.cardId).toBeTruthy();
  });

  it("accepts a lowercase status, because a status is not a case-sensitive protocol", async () => {
    request.mockResolvedValueOnce(fundCompleted({ status: "completed" })).mockResolvedValueOnce(swervCard());
    await expect(adapter.fundVirtualCard("card_123456789", 10, "USD")).resolves.toMatchObject({
      providerStatus: "COMPLETED",
    });
  });

  it.each(["FAILED", "DECLINED", "REJECTED", "CANCELLED", "REVERSED", "EXPIRED"])(
    "throws a DEFINITE failure on a %s funding, so the route refunds",
    async (status) => {
      request.mockResolvedValueOnce(fundCompleted({ status }));
      const err = await adapter.fundVirtualCard("card_123456789", 10, "USD").catch((e) => e);
      expect(err).toBeInstanceOf(SwervFundNotSettledError);
      expect((err as SwervFundNotSettledError).isDefiniteFailure).toBe(true);
    },
  );

  it("does NOT re-read the card when the funding was not settled", async () => {
    // One call, not two. A second round trip after a refusal is a wasted request, and reading
    // the card would invite treating its balance as evidence the funding worked.
    request.mockResolvedValueOnce(fundCompleted({ status: "FAILED" }));
    await adapter.fundVirtualCard("card_123456789", 10, "USD").catch(() => {});
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["PENDING", "an in-flight status"],
    ["PROCESSING", "an in-flight status"],
    ["APPROVED", "an authorisation, which is not a settlement"],
    ["SOMETHING_NEW", "a status this build has never seen"],
  ])("treats %s as INDETERMINATE, not a failure — %s", async (status) => {
    /*
     * The load-bearing distinction. Swerv confirmed funding is synchronous, so a non-settled
     * answer may still mean the money moved — and refunding then leaves the card funded at the
     * issuer AND the naira returned. Only an explicitly named terminal status may refund.
     *
     * APPROVED is here on purpose: `mapSwervTransactionStatus` maps it to SUCCESS for display,
     * which is too broad for a decision about creating card balance.
     */
    request.mockResolvedValueOnce(fundCompleted({ status }));
    const err = await adapter.fundVirtualCard("card_123456789", 10, "USD").catch((e) => e);
    expect(err).toBeInstanceOf(SwervFundNotSettledError);
    expect((err as SwervFundNotSettledError).isDefiniteFailure).toBe(false);
  });

  it("treats a missing transaction object as indeterminate, not success", async () => {
    /*
     * This is the exact old fixture — `{ message: "ok" }` — and it used to pass as a funding.
     * Fund is not one of Swerv's message-only endpoints, so an empty body on it is an anomaly,
     * and reading an anomaly as success is what created card balance PulsePay could not prove
     * existed at the issuer.
     */
    request.mockResolvedValueOnce({ message: "ok" });
    const err = await adapter.fundVirtualCard("card_123456789", 10, "USD").catch((e) => e);
    expect(err).toBeInstanceOf(SwervFundNotSettledError);
    expect((err as SwervFundNotSettledError).isDefiniteFailure).toBe(false);
  });

  it("treats an entirely empty response as indeterminate", async () => {
    // SwervClient returns undefined for an empty 200.
    request.mockResolvedValueOnce(undefined);
    const err = await adapter.fundVirtualCard("card_123456789", 10, "USD").catch((e) => e);
    expect(err).toBeInstanceOf(SwervFundNotSettledError);
    expect((err as SwervFundNotSettledError).isDefiniteFailure).toBe(false);
  });

  it("does not classify a TRANSPORT failure as a definite failure", async () => {
    /*
     * A timeout says nothing about whether Swerv applied the funding. It must not reach the
     * refund branch, which is why the throw for a non-settled body happens outside the catch
     * that wraps the HTTP call.
     */
    request.mockRejectedValueOnce(new Error("socket hang up"));
    const err = await adapter.fundVirtualCard("card_123456789", 10, "USD").catch((e) => e);
    expect(fundingDefinitelyFailed(err)).toBe(false);
  });

  it("still settles withdrawal by WEBHOOK, not by its own response", () => {
    /*
     * The asymmetry Swerv confirmed, pinned so a future "make fund and withdraw consistent"
     * refactor has to argue with a test. Fund settles in its response; withdraw does not.
     */
    expect(adapter.withdrawalSettlement).toBe("CONFIRMED_BY_WEBHOOK");
    expect((adapter as unknown as Record<string, unknown>).fundingSettlement).toBeUndefined();
  });
});

// ── Scope boundaries ─────────────────────────────────────────────────────────

describe("operations Swerv cannot serve", () => {
  it("refuses listVirtualCards rather than returning an empty list", async () => {
    // Swerv's GET /cards is business-wide and its card object has no customer id,
    // so "[]" would be a false statement that the user owns no cards.
    await expect(adapter.listVirtualCards("user-1")).rejects.toBeInstanceOf(
      UnsupportedOperationError,
    );
  });

  it("explains that virtual_cards is the authority for card ownership", async () => {
    await expect(adapter.listVirtualCards("user-1")).rejects.toThrow(/virtual_cards/);
  });

  it("refuses merchant token operations, which Swerv does not document", async () => {
    await expect(adapter.listMerchantTokens("card_1")).rejects.toBeInstanceOf(
      UnsupportedOperationError,
    );
    await expect(adapter.revokeMerchantToken("card_1", "t")).rejects.toBeInstanceOf(
      UnsupportedOperationError,
    );
  });

  it("refuses bulk customer card termination instead of substituting blacklist", async () => {
    // Blacklisting is a different action with different consequences.
    await expect(adapter.terminateCustomerCards("cus_1")).rejects.toBeInstanceOf(
      UnsupportedOperationError,
    );
  });
});

describe("banking stays with 9PSB", () => {
  // Swerv's API does offer these. The adapter refuses them anyway, because two
  // sources of banking truth is a ledger problem and two sources of identity truth
  // is a compliance problem.
  const bankingCalls: Array<[string, () => Promise<unknown>]> = [
    ["createVirtualAccount", () => adapter.createVirtualAccount({ accountReference: "r", accountName: "n", customerEmail: "e", customerName: "c" })],
    ["getVirtualAccount", () => adapter.getVirtualAccount("r")],
    ["verifyBvn", () => adapter.verifyBvn({ bvn: "1", name: "n", dateOfBirth: "d", mobileNo: "m" })],
    ["verifyNin", () => adapter.verifyNin("1")],
    ["completeIdentityOtp", () => adapter.completeIdentityOtp("r", "1")],
    ["upgradeWalletTier", () => adapter.upgradeWalletTier({ accountNumber: "a", bvn: "b", nin: "n", accountName: "an", phoneNumber: "p", tier: "2", email: "e" })],
    ["getBanks", () => adapter.getBanks()],
    ["verifyBankAccount", () => adapter.verifyBankAccount("a", "b")],
    ["disburseFunds", () => adapter.disburseFunds({ amount: 1, reference: "r", narration: "n", destinationBankCode: "b", destinationAccountNumber: "a", sourceAccountNumber: "s" })],
    ["getDisbursementStatus", () => adapter.getDisbursementStatus("r")],
    ["verifyTransaction", () => adapter.verifyTransaction("r")],
    ["initializeCardPayment", () => adapter.initializeCardPayment({ email: "e", amountNgn: 1, reference: "r", callbackUrl: "u" })],
    ["verifyCardPayment", () => adapter.verifyCardPayment("r")],
  ];

  for (const [name, call] of bankingCalls) {
    it(`${name} throws UnsupportedOperationError`, async () => {
      await expect(call()).rejects.toBeInstanceOf(UnsupportedOperationError);
    });
  }

  it("makes no HTTP call when refusing", async () => {
    await expect(adapter.getBanks()).rejects.toBeTruthy();
    expect(request).not.toHaveBeenCalled();
  });
});

// ── Webhook parsing and health ───────────────────────────────────────────────

describe("processWebhook", () => {
  it("maps a card.transaction event onto the standard envelope", async () => {
    const event = await adapter.processWebhook(
      {
        event: "card.transaction",
        data: {
          card_id: "card_1", reference: "ref_1", amount: 1250, currency: "USD",
          status: "APPROVED", type: "DEBIT", category: "Transaction", merchant_name: "Google Inc",
        },
      },
      "",
    );

    expect(event.provider).toBe("swerv");
    expect(event.eventType).toBe("card.transaction");
    expect(event.reference).toBe("ref_1");
    expect(event.amount).toBe(12.5);
    expect(event.currency).toBe("USD");
    expect(event.status).toBe("APPROVED");
    expect(event.metadata).toMatchObject({ cardId: "card_1", merchantName: "Google Inc" });
  });

  it("preserves the raw payload for audit", async () => {
    const raw = { event: "card.created", data: { id: "card_1" } };
    expect((await adapter.processWebhook(raw, "")).rawPayload).toBe(raw);
  });

  it("survives a shapeless payload", async () => {
    const event = await adapter.processWebhook({}, "");
    expect(event.eventType).toBe("unknown");
    expect(event.reference).toBe("");
  });
});

describe("checkProviderHealth", () => {
  it("proves the whole auth chain with an authenticated read", async () => {
    // the issuer's diagnostics reported authOk:true while every card creation failed,
    // because nothing checked past authentication.
    request.mockResolvedValueOnce({ id: "bus_1", name: "PulsePay" });
    const health = await adapter.checkProviderHealth();
    expect(request).toHaveBeenCalledWith("GET", "/business");
    expect(health.healthy).toBe(true);
    expect(health.message).toBe("sandbox");
  });

  it("reports unhealthy with the reason when the call fails", async () => {
    request.mockRejectedValueOnce(new Error("connect ECONNREFUSED"));
    const health = await adapter.checkProviderHealth();
    expect(health.healthy).toBe(false);
    expect(health.message).toContain("ECONNREFUSED");
  });

  it("reports unconfigured without calling out", async () => {
    delete process.env.SWERV_BUSINESS_ID;
    delete process.env.SWERV_SECRET_KEY;
    const health = await adapter.checkProviderHealth();
    expect(health.healthy).toBe(false);
    expect(health.message).toContain("not configured");
    expect(request).not.toHaveBeenCalled();
  });
});


/**
 * The card product, and why the type is derived rather than configured.
 * ─────────────────────────────────────────────────────────────────────────────
 * Reported as "we don't use NGN, only Mastercard". The default was VISA/DEFAULT — Swerv's easiest
 * combination, not PulsePay's contracted one — so every issuance requested a brand we do not sell.
 *
 * Fixing that exposed a configuration trap worth a test of its own. Swerv's USD Mastercard supports
 * LITE and nothing else, and the type was a second, independent environment variable. So an operator
 * switching to the correct brand by setting `SWERV_USD_CARD_ISSUER=MASTERCARD` left the type at
 * `DEFAULT` and got a refusal from our own adapter:
 *
 *     Swerv does not support USD/MASTERCARD/DEFAULT
 *
 * Two variables that must agree, where one of them has only one legal value, is a trap rather than a
 * choice. The type is now derived when the issuer leaves no alternative.
 */
describe("the USD card product", () => {
  beforeEach(() => {
    delete process.env.SWERV_USD_CARD_ISSUER;
    delete process.env.SWERV_USD_CARD_TYPE;
  });

  it("defaults to the contracted programme — Mastercard — with no variables set", async () => {
    request
      .mockResolvedValueOnce({ card_id: "c1" })
      .mockResolvedValueOnce(swervCard({ id: "c1" }));
    await adapter.createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N" });
    expect(request.mock.calls[0][2]).toMatchObject({ issuer: "MASTERCARD", type: "LITE" });
  });

  it("derives LITE from MASTERCARD, so setting the issuer alone cannot break issuance", async () => {
    /*
     * THE regression this file exists to prevent. Before the type was derived, this exact
     * single-variable change made every USD card fail with a message that reads like a Swerv problem.
     */
    process.env.SWERV_USD_CARD_ISSUER = "MASTERCARD";
    request
      .mockResolvedValueOnce({ card_id: "c2" })
      .mockResolvedValueOnce(swervCard({ id: "c2" }));
    await adapter.createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N" });
    expect(request.mock.calls[0][2]).toMatchObject({ issuer: "MASTERCARD", type: "LITE" });
  });

  it("still honours an explicit type where the issuer allows a choice", async () => {
    // VISA supports DEFAULT, LITE and COOPERATE, so deriving would be overriding a real decision.
    process.env.SWERV_USD_CARD_ISSUER = "VISA";
    request
      .mockResolvedValueOnce({ card_id: "c3" })
      .mockResolvedValueOnce(swervCard({ id: "c3" }));
    await adapter.createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N" });
    // Unset means derive; VISA has several legal types, so it falls back to DEFAULT rather than guessing.
    expect(request.mock.calls[0][2]).toMatchObject({ issuer: "VISA", type: "DEFAULT" });
  });

  it("still refuses a pairing that is genuinely illegal", async () => {
    /*
     * Derivation must not become "silently correct whatever was asked for". An explicit DEFAULT on
     * MASTERCARD is a mistake worth reporting, not one to paper over — the operator believes they have
     * configured something they have not.
     */
    process.env.SWERV_USD_CARD_ISSUER = "MASTERCARD";
    process.env.SWERV_USD_CARD_TYPE = "DEFAULT";
    await expect(
      adapter.createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N" }),
    ).rejects.toThrow(/MASTERCARD supports: LITE/);
  });

  it("ignores an unrecognised type rather than sending it", async () => {
    // A typo must not reach Swerv as an `oneof` validation failure nobody can read.
    process.env.SWERV_USD_CARD_TYPE = "PLATINUM";
    request
      .mockResolvedValueOnce({ card_id: "c4" })
      .mockResolvedValueOnce(swervCard({ id: "c4" }));
    await adapter.createVirtualCard({ userId: "u", currency: "USD", nameOnCard: "N" });
    expect(request.mock.calls[0][2]).toMatchObject({ issuer: "MASTERCARD", type: "LITE" });
  });
});


/**
 * Swerv reports the KYC tier as an ENGLISH WORD, and PulsePay was reading it with `/(\d+)/`.
 *
 * A fully verified customer reads back as `{ "status": "APPROVED", "tier": "TWO" }`. There is no
 * digit in "TWO", so the match failed, `isCardEligible` returned `undefined`, `card_eligible` stayed
 * null, and the card screen reported "we're still verifying your details" permanently.
 *
 * The customer was approved at the issuer, at the required tier, with every field verified — and
 * PulsePay could not tell. Nothing retried into a fix because nothing was failing: every call
 * succeeded and the answer was simply unreadable. It presented as a KYC problem for hours and was a
 * string-parsing problem.
 *
 * Their enum takes only "FULL" on the way IN while the customer object reports ONE/TWO/THREE on the
 * way OUT. The asymmetry is theirs; this is the only place that knows about it.
 */
describe("Swerv's tier is a word, not a number", () => {
  it("reads the value their live sandbox actually returns", async () => {
    expect(parseSwervTier("TWO")).toBe(2);
  });

  it.each([
    ["ONE", 1],
    ["TWO", 2],
    ["THREE", 3],
    ["two", 2],
    ["  Two  ", 2],
    ["TIER_TWO", 2],
    ["tier-three", 3],
    ["tier two", 2],
    ["ZERO", 0],
  ])("reads %o as %i", (raw, expected) => {
    expect(parseSwervTier(raw)).toBe(expected);
  });

  it("still reads digits, so a future numeric change keeps working", () => {
    // The old behaviour is kept rather than swapped: both forms now work.
    expect(parseSwervTier("2")).toBe(2);
    expect(parseSwervTier("tier-2")).toBe(2);
    expect(parseSwervTier("TIER_2")).toBe(2);
  });

  it.each([[""], ["   "], [null], [undefined], ["PLATINUM"], ["N/A"]])(
    "is undefined for %o rather than guessing",
    (raw) => {
      /*
       * `undefined` not `false`, and the distinction is load-bearing: `false` asserts the customer is
       * NOT eligible, which PulsePay shows them as a verification problem. Guessing that from a
       * string nobody has seen before is a claim about somebody's KYC state.
       */
      expect(parseSwervTier(raw as never)).toBeUndefined();
    },
  );

  it("does not match a word inside another word", () => {
    // "ONE" inside "MONEY" must not read as tier 1.
    expect(parseSwervTier("MONEY")).toBeUndefined();
  });

  it("makes an APPROVED / TWO customer card-eligible end to end", async () => {
    /*
     * The whole point, asserted through the adapter rather than the helper: this exact payload was
     * returning `cardEligible: undefined` and stalling the card screen.
     */
    request.mockResolvedValueOnce({
      id: "cus_1",
      first_name: "Godson",
      last_name: "Chukwuemeka",
      status: "APPROVED",
      tier: "TWO",
      is_blacklisted: false,
    });
    const customer = await adapter.getCustomer("cus_1");
    expect(customer.cardEligible).toBe(true);
  });

  it("keeps a tier-ONE customer ineligible rather than unknown", async () => {
    // Below full KYC is a real answer: not eligible yet, and the pending copy is correct for it.
    request.mockResolvedValueOnce({ id: "cus_1", status: "APPROVED", tier: "ONE" });
    expect((await adapter.getCustomer("cus_1")).cardEligible).toBe(false);
  });

  it("still refuses a blacklisted customer whatever the tier says", async () => {
    request.mockResolvedValueOnce({ id: "cus_1", status: "APPROVED", tier: "TWO", is_blacklisted: true });
    expect((await adapter.getCustomer("cus_1")).cardEligible).toBe(false);
  });
});


/**
 * A funding that PROCESSES then lands must report SUCCESS to the customer.
 *
 * ## The defect
 *
 * `POST /cards/{id}/fund` returns `PROCESSING`, not `COMPLETED` — verified on a live sandbox card
 * for both currencies — and then settles within seconds. `classifyFundResponse` correctly calls
 * that indeterminate, so `fundVirtualCard` threw on EVERY top-up, the route took its 202 branch on
 * every top-up, and the customer was told "we are still confirming this funding" every time,
 * including the overwhelming majority that had already succeeded.
 *
 * The plain-success response, the funded email and the receipt were dead code in production. The
 * report was blunt about the symptom: *"I have never seen card transaction said successful even
 * when its successful."*
 *
 * ## Why the fix is not to widen the settled set
 *
 * `settled` is permission to create card balance. `PROCESSING` is the issuer saying it has not
 * decided, and crediting on it is the phantom-money defect `fundSettlement.ts` exists to prevent.
 * So the funding is proven instead — located in the issuer's own card ledger by the identifier the
 * fund call returned — and only a terminal success there settles it. The bar is unchanged; the
 * evidence is a second read rather than an assumption about the first.
 */
describe("fundVirtualCard confirms a PROCESSING funding from the card ledger", () => {
  /*
   * The real schedule is ~3.5s of deliberate waiting, which is right in front of a customer
   * watching a spinner and wrong inside a test suite. Zeroed here rather than branching on
   * NODE_ENV in the adapter, so these tests execute the same loop production does.
   */
  beforeEach(() => {
    process.env.SWERV_ALLOW_MONEY_MOVEMENT = "true";
  });

  /**
   * The verified live shape of a fund response: `PROCESSING`, with both identifiers present.
   *
   * Its own fixture rather than the `fundCompleted` one above, because the identifiers have to
   * line up with the ledger rows each test returns — that correspondence IS the thing under test,
   * and a fixture whose ids silently failed to match would make every assertion here vacuous.
   */
  const fundProcessing = (over: Record<string, unknown> = {}) => ({
    message: "Card funding is processing",
    transaction: {
      id: "txn_1",
      reference: "ref_1",
      status: "PROCESSING",
      category: "FUNDING",
      type: "CREDIT",
      ...over,
    },
  });

  /** Whatever `getVirtualCard` needs after a confirmation; these tests assert on the receipt. */
  const CARD_ROW = { id: "card_123456789", status: "active", currency: "USD", balance: 10 };

  it("keeps the real schedule short and bounded", () => {
    /*
     * The fallback is not a failure — it is the 202 that already worked, plus a reconciler that
     * settles the row within two minutes. So a slow provider must never be able to hold a money
     * request open, and the budget is capped rather than generous.
     */
    const total = REAL_DELAYS.reduce((a, b) => a + b, 0);
    expect(REAL_DELAYS.length).toBeLessThanOrEqual(3);
    expect(total).toBeLessThanOrEqual(5_000);
    expect(REAL_DELAYS[0]).toBeGreaterThan(0);
  });

  it("returns a settled receipt once the ledger shows the funding COMPLETED", async () => {
    request
      .mockResolvedValueOnce(fundProcessing())
      .mockResolvedValueOnce([{ id: "txn_1", status: "COMPLETED", category: "FUNDING" }])
      .mockResolvedValue(CARD_ROW);

    const receipt = await adapter.fundVirtualCard("card_123456789", 10, "USD");
    expect(receipt.providerStatus).toBe("COMPLETED");
  });

  it("reads the ledger, not the fund endpoint again — a retry would double-fund", async () => {
    /*
     * The single most important property here. Confirmation must be a READ. Re-POSTing to
     * `/fund` to "check" would instruct a second funding against a wallet already debited once.
     */
    request
      .mockResolvedValueOnce(fundProcessing())
      .mockResolvedValueOnce([{ id: "txn_1", status: "COMPLETED" }])
      .mockResolvedValue(CARD_ROW);

    await adapter.fundVirtualCard("card_123456789", 10, "USD");

    const fundCalls = request.mock.calls.filter(
      (c) => String(c[0]).toUpperCase() === "POST" && String(c[1]).includes("/fund"),
    );
    expect(fundCalls).toHaveLength(1);
    const ledgerCalls = request.mock.calls.filter(
      (c) => String(c[0]).toUpperCase() === "GET" && String(c[1]).includes("/transactions"),
    );
    expect(ledgerCalls.length).toBeGreaterThanOrEqual(1);
  });

  it("retries the ledger read, because settlement takes a moment", async () => {
    request
      .mockResolvedValueOnce(fundProcessing())
      // Not there yet, then still processing, then settled.
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "txn_1", status: "PROCESSING" }])
      .mockResolvedValueOnce([{ id: "txn_1", status: "COMPLETED" }])
      .mockResolvedValue(CARD_ROW);

    const receipt = await adapter.fundVirtualCard("card_123456789", 10, "USD");
    expect(receipt.providerStatus).toBe("COMPLETED");
  });

  it("stays INDETERMINATE when the ledger never confirms — the 202 path is preserved", async () => {
    request
      .mockResolvedValueOnce(fundProcessing())
      .mockResolvedValue([{ id: "txn_1", status: "PROCESSING" }]);

    const err = await adapter.fundVirtualCard("card_123456789", 10, "USD").catch((e) => e);
    expect(err).toBeInstanceOf(SwervFundNotSettledError);
    expect((err as SwervFundNotSettledError).isDefiniteFailure).toBe(false);
  });

  it("does NOT become a definite failure when the ledger reports DECLINED", async () => {
    /*
     * `isDefiniteFailure` is the route's permission to refund. A refusal discovered on a ledger
     * read must not grant it: refunding a funding the issuer actually applied leaves the card
     * funded AND the naira returned, and that decision belongs to the reconciler, which has a
     * grace period and — for a refund — a human.
     */
    request
      .mockResolvedValueOnce(fundProcessing())
      .mockResolvedValue([{ id: "txn_1", status: "DECLINED" }]);

    const err = await adapter.fundVirtualCard("card_123456789", 10, "USD").catch((e) => e);
    expect(err).toBeInstanceOf(SwervFundNotSettledError);
    expect(fundingDefinitelyFailed(err)).toBe(false);
  });

  it("does not attempt a confirmation at all when the response carried no identifier", async () => {
    /*
     * An identifier match is mandatory — matching by amount and time would settle one top-up on
     * another's evidence. With no identifier there is nothing honest to do, so no ledger read is
     * even issued.
     */
    request.mockResolvedValueOnce({ message: "Card funding is processing" });
    await adapter.fundVirtualCard("card_123456789", 10, "USD").catch(() => {});
    expect(
      request.mock.calls.filter((c) => String(c[1]).includes("/transactions")),
    ).toHaveLength(0);
  });

  it("survives a ledger read that throws — failing to ask is not a statement about the money", async () => {
    request
      .mockResolvedValueOnce(fundProcessing())
      .mockRejectedValue(new Error("socket hang up"));

    const err = await adapter.fundVirtualCard("card_123456789", 10, "USD").catch((e) => e);
    expect(err).toBeInstanceOf(SwervFundNotSettledError);
    expect(fundingDefinitelyFailed(err)).toBe(false);
  });

  it("never tries to confirm an explicit terminal refusal", async () => {
    /*
     * A named DECLINED from the fund call is already the route's cue to refund. A ledger read
     * cannot improve on it, and three round trips before every refund would delay the one branch
     * where the customer is currently out of pocket.
     */
    request.mockResolvedValueOnce(fundProcessing({ status: "FAILED" }));
    const err = await adapter.fundVirtualCard("card_123456789", 10, "USD").catch((e) => e);
    expect(fundingDefinitelyFailed(err)).toBe(true);
    expect(
      request.mock.calls.filter((c) => String(c[1]).includes("/transactions")),
    ).toHaveLength(0);
  });
});
