import { describe, it, expect, beforeEach, vi } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
process.env.SWERV_BUSINESS_ID = "bsn_test";
process.env.SWERV_SECRET_KEY = "sk_test";

const request = vi.fn();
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
    cardholder: {
      phone: "08012345678",
      documentType: "NIN",
      documentNumber: "12345678901",
    },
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
    process.env.SWERV_USD_CARD_ISSUER = "MASTERCARD";
    await create("VISA");
    expect(sentBody()).toMatchObject({ issuer: "VISA" });
  });

  it("still pairs each network with a type Swerv accepts for it", async () => {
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
    await create(undefined);
    expect(sentBody()).toMatchObject({ issuer: "MASTERCARD", type: "LITE" });
  });
});

describe("an unrecognised network is refused, never substituted", () => {
  it.each(["AMEX", "VERVE", "MASTER_CARD", "visa card", "🙂"])(
    "refuses %s rather than issuing the default",
    async (bad) => {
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
    request
      .mockResolvedValueOnce({ card_id: "card_ngn" })
      .mockResolvedValueOnce(card({ id: "card_ngn", currency: "NGN", issuer: "Verve" }));

    await adapter.createVirtualCard({
      userId: "u-1", currency: "NGN", nameOnCard: "N", network: "VISA",
    });

    expect(sentBody()).toMatchObject({ issuer: "VERVE", type: "DEFAULT" });
  });
});
