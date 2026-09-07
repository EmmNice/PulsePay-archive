/**
 * The customer chooses the card network, and gets the one they chose.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why this is a money test and not a UI test
 *
 * The scheme is a visible property of the product somebody is paying a non-refundable issuance fee
 * for: some merchants take one network and not the other, and the logo is printed on the card face.
 * So the two failure modes worth guarding are both about taking payment for the wrong thing:
 *
 *   substitution — the customer picks Visa, pays, and is issued a Mastercard. Worse than an error,
 *                  because it succeeds: the money is gone and the card is wrong.
 *   silent default — an unrecognised value quietly becomes the configured network. Same outcome, and
 *                  a typo in one client build would do it to every customer at once with nothing in
 *                  the logs.
 *
 * Both are prevented by refusing rather than falling back, which is what these tests pin.
 *
 * It used to be an environment variable, which made the network an operator setting — the wrong owner
 * for a choice only the cardholder can make.
 */

import { describe, it, expect, beforeEach, vi } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.SWERV_BUSINESS_ID = "bsn_test";
process.env.SWERV_SECRET_KEY = "sk_test";

const request = vi.fn();
/*
 * Partial mock: the real module also exports `toPaymentError`, which the adapter's own catch path uses
 * to classify provider failures. Replacing the whole module would remove it and every refusal would
 * surface as "no toPaymentError export" instead of the ValidationError under test.
 */
vi.mock("../SwervClient.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  swervClient: { request: (...a: unknown[]) => request(...(a as [])) },
}));
vi.mock("../../../providerCustomers.js", () => ({
  getProviderCustomerId: async () => "cus_swerv_001",
}));

const { SwervAdapter } = await import("../../SwervAdapter.js");
const { ValidationError } = await import("../../../types/errors.js");

const adapter = new SwervAdapter();

/** A minimal card read-back, so `createVirtualCard` completes. */
const card = (over: Record<string, unknown> = {}) => ({
  id: "card_1",
  currency: "USD",
  issuer: "Mastercard",
  type: "LITE",
  masked_pan: "•••• •••• •••• 4242",
  balance: 1,
  status: "ACTIVE",
  ...over,
});

/** The body sent to `POST /cards`. */
const sentBody = () => request.mock.calls[0]![2] as Record<string, unknown>;

beforeEach(() => {
  request.mockReset();
  delete process.env.SWERV_USD_CARD_ISSUER;
  delete process.env.SWERV_USD_CARD_TYPE;
});

async function create(network?: string) {
  request
    .mockResolvedValueOnce({ card_id: "card_1" })
    .mockResolvedValueOnce(card());
  return adapter.createVirtualCard({
    userId: "u-1",
    currency: "USD",
    nameOnCard: "ADA OBI",
    ...(network ? { network } : {}),
  });
}

describe("the network the customer picked is the network requested", () => {
  it("sends VISA when Visa was chosen", async () => {
    await create("VISA");
    expect(sentBody()).toMatchObject({ issuer: "VISA" });
  });

  it("sends MASTERCARD when Mastercard was chosen", async () => {
    await create("MASTERCARD");
    expect(sentBody()).toMatchObject({ issuer: "MASTERCARD" });
  });

  it("overrides the configured default rather than being overridden by it", async () => {
    /*
     * The ordering that matters. If the environment variable won, a customer choosing Visa on a
     * Mastercard-configured deployment would pay for Visa and receive Mastercard — and the deployment
     * default is Mastercard, so that is the live case rather than a hypothetical one.
     */
    process.env.SWERV_USD_CARD_ISSUER = "MASTERCARD";
    await create("VISA");
    expect(sentBody()).toMatchObject({ issuer: "VISA" });
  });

  it("still pairs each network with a type Swerv accepts for it", async () => {
    /*
     * Mastercard is LITE-only at Swerv; Visa's default is DEFAULT. The customer chooses a brand, not a
     * product code, so the type has to follow from the brand or the request is rejected by the provider
     * for a reason the customer cannot act on.
     */
    await create("MASTERCARD");
    expect(sentBody()).toMatchObject({ issuer: "MASTERCARD", type: "LITE" });

    request.mockReset();
    await create("VISA");
    expect(sentBody()).toMatchObject({ issuer: "VISA", type: "DEFAULT" });
  });

  it("accepts a lowercase or padded value, since it crosses an HTTP boundary", async () => {
    await create("  visa ");
    expect(sentBody()).toMatchObject({ issuer: "VISA" });
  });

  it("falls back to the configured default when the customer expressed no choice", async () => {
    // An older client that sends no network must keep working, and must get the contracted product.
    await create(undefined);
    expect(sentBody()).toMatchObject({ issuer: "MASTERCARD", type: "LITE" });
  });
});

describe("an unrecognised network is refused, never substituted", () => {
  it.each(["AMEX", "VERVE", "MASTER_CARD", "visa card", "🙂"])(
    "refuses %s rather than issuing the default",
    async (bad) => {
      /*
       * Refusing is the whole point. A silent fallback would take the customer's money and hand them a
       * different product than the one they picked — and because it returns 200, nothing anywhere would
       * record that it happened.
       */
      await expect(
        adapter.createVirtualCard({
          userId: "u-1",
          currency: "USD",
          nameOnCard: "ADA OBI",
          network: bad,
        }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(request, "nothing may be sent to the provider on a refused network").not.toHaveBeenCalled();
    },
  );

  it("names both offered networks in the refusal, so the caller can correct it", async () => {
    await expect(
      adapter.createVirtualCard({ userId: "u-1", currency: "USD", nameOnCard: "N", network: "AMEX" }),
    ).rejects.toThrow(/VISA and MASTERCARD/i);
  });
});

describe("naira is not offered a choice", () => {
  it("ignores a requested network for NGN rather than refusing it", async () => {
    /*
     * Verve is the only naira scheme the issuer supports, so there is nothing to choose. Ignoring
     * the field rather than rejecting it keeps working any client that always sends one — and both
     * apps do hold a network in state, showing the picker for USD only.
     *
     * This asserted a currency refusal until 2026-09-07, when Swerv's Verve product became the
     * contracted naira card. Now the request goes through and the network is simply not honoured,
     * which is the behaviour the surrounding describe block was always named for.
     */
    request
      .mockResolvedValueOnce({ card_id: "card_ngn" })
      .mockResolvedValueOnce(card({ id: "card_ngn", currency: "NGN", issuer: "Verve" }));

    await adapter.createVirtualCard({
      userId: "u-1", currency: "NGN", nameOnCard: "N", network: "VISA",
    });

    // VISA was asked for and Verve was issued — deliberately, because asking for a naira Visa is
    // asking for a product that does not exist, and refusing would break a client for no gain.
    expect(sentBody()).toMatchObject({ issuer: "VERVE", type: "DEFAULT" });
  });
});
