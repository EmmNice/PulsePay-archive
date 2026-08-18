import { describe, expect, it } from "vitest";
import {
  FlutterwaveProvider,
  UnconfiguredFlutterwaveProvider,
} from "./FlutterwaveProvider.js";
import { createEgressTransport } from "./egress/transport.js";
import { allStrategies, strategyFor } from "./strategies/index.js";
import { CAPABILITIES, type Capability } from "../types.js";
import { fromDecimalString } from "../../money/index.js";
import type { FlutterwaveSettings } from "../../config/flutterwave.js";
import {
  DOC_COLLECTION_SUBACCOUNT,
  DOC_COLLECTION_WEBHOOK,
  DOC_DYNAMIC_VIRTUAL_ACCOUNT,
  DOC_PAYOUT_SUBACCOUNT,
  DOC_STATIC_VIRTUAL_ACCOUNT,
  DOC_TRANSFER_CREATED,
  DOC_VERIFIED_COLLECTION,
  createTransportDouble,
  timeoutError,
} from "../../__tests__/support/providerDouble.js";

const baseSettings: FlutterwaveSettings = {
  baseUrl: "https://api.flutterwave.test",
  timeoutMs: 5_000,
  environment: "sandbox",
  referencePrefix: "PPC",
  vaMode: "dynamic_only",
  egress: { mode: "direct", proxyUrl: null },
};

const credentials = {
  secretKey: "FLWSECK_TEST-abc123-X",
  publicKey: null,
  secretHash: "the-configured-hash",
};

function build(overrides: {
  structure?: Parameters<typeof strategyFor>[0];
  settings?: Partial<FlutterwaveSettings>;
  whitelisted?: boolean;
} = {}) {
  const transport = createTransportDouble();
  const settings = { ...baseSettings, ...overrides.settings };
  const provider = new FlutterwaveProvider({
    credentials,
    settings,
    strategy: strategyFor(overrides.structure ?? "payout_subaccount_wallet"),
    egress: createEgressTransport(settings, transport.fetch, overrides.whitelisted ?? false),
    fetchImpl: transport.fetch,
  });
  return { provider, transport };
}

const ngn = (decimal: string) => fromDecimalString(decimal, "NGN");

describe("declared capabilities", () => {
  it("declares only capabilities from the known set", () => {
    const { provider } = build();
    for (const capability of provider.capabilities()) {
      expect(CAPABILITIES as readonly string[], capability).toContain(capability);
    }
  });

  it("adds the structure's capabilities to the base set", () => {
    const wallet = build({ structure: "payout_subaccount_wallet" }).provider;
    expect(wallet.supports("merchant.payout_subaccount")).toBe(true);
    expect(wallet.supports("merchant.collection_subaccount")).toBe(false);

    const split = build({ structure: "collection_subaccount_split" }).provider;
    expect(split.supports("merchant.collection_subaccount")).toBe(true);
    expect(split.supports("split.percentage")).toBe(true);
    expect(split.supports("merchant.payout_subaccount")).toBe(false);
  });

  it("declares no merchant capability under platform_of_record", () => {
    // There is no provider-side merchant object under that model, so claiming one
    // would be false.
    const { provider } = build({ structure: "platform_of_record" });
    expect(provider.supports("merchant.payout_subaccount")).toBe(false);
    expect(provider.supports("merchant.collection_subaccount")).toBe(false);
  });

  it("offers the provider's funding simulator only in sandbox", () => {
    // A simulator reachable in production is a way to invent money.
    expect(build({ settings: { environment: "sandbox" } }).provider.supports(
      "sandbox.simulate_funding",
    )).toBe(true);
    expect(build({ settings: { environment: "production" } }).provider.supports(
      "sandbox.simulate_funding",
    )).toBe(false);
  });

  it("does not claim a capability for an endpoint we have no documentation for", () => {
    // Card, USSD and mobile-money charge endpoints are deliberately absent: the
    // NGN flow is bank transfer, and enabling another method needs FLW-METHODS.
    const { provider } = build();
    const claimed = [...provider.capabilities()];
    expect(claimed).not.toContain("charge.card" as Capability);
  });
});

describe("creating a virtual account", () => {
  it("creates a dynamic account and reports what the payer must send", async () => {
    const { provider, transport } = build();
    transport.reply(200, DOC_DYNAMIC_VIRTUAL_ACCOUNT);

    const result = await provider.createVirtualAccount({
      reference: "PPC-INV-001",
      kind: "dynamic",
      currency: "NGN",
      expectedAmount: ngn("100.00"),
      customerEmail: "payer@example.test",
    });

    expect(result.outcome).toBe("success");
    if (result.outcome !== "success") return;
    expect(result.value.accountNumber).toBe("9519802749");
    expect(result.value.bankName).toBe("Flutterwave MFB");
    /*
     * ₦102.00, not ₦100.00.
     *
     * The provider adds its fee to what the payer is asked to transfer. Showing the
     * transaction amount instead would produce an underpayment, which the provider
     * then auto-reverses — so the payer's money makes a round trip and the merchant
     * is never paid.
     */
    expect(result.value.amountToTransfer?.minor).toBe(10_200);
    expect(result.value.expiresAt).toBeInstanceOf(Date);
  });

  it("requires an amount for a dynamic account", async () => {
    const { provider } = build();
    const result = await provider.createVirtualAccount({
      reference: "PPC-INV-002",
      kind: "dynamic",
      currency: "NGN",
      customerEmail: "payer@example.test",
    });
    expect(result.outcome).toBe("error");
    if (result.outcome === "error") expect(result.code).toBe("dynamic_account_amount_required");
  });

  it("refuses a static account without a director's identity", async () => {
    // The provider requires a BVN or NIN, which is a natural person's identifier. A
    // business does not have one, so this cannot be defaulted.
    const { provider } = build({ settings: { vaMode: "dynamic_and_static" } });
    const result = await provider.createVirtualAccount({
      reference: "PPC-STATIC-1",
      kind: "static",
      currency: "NGN",
      customerEmail: "support@acme.test",
    });
    expect(result.outcome).toBe("error");
    if (result.outcome === "error") {
      expect(result.code).toBe("static_account_identity_required");
      expect(result.message).toMatch(/FLW-VA-STATIC-IDENTITY/);
    }
  });

  it("refuses a static account while static mode is disabled", async () => {
    const { provider } = build({ settings: { vaMode: "dynamic_only" } });
    const result = await provider.createVirtualAccount({
      reference: "PPC-STATIC-2",
      kind: "static",
      currency: "NGN",
      customerEmail: "support@acme.test",
      identity: { bvn: "12345678901" },
    });
    expect(result.outcome).toBe("error");
    if (result.outcome === "error") expect(result.code).toBe("static_accounts_disabled");
  });

  it("creates a static account when enabled and identified", async () => {
    const { provider, transport } = build({ settings: { vaMode: "dynamic_and_static" } });
    transport.reply(200, DOC_STATIC_VIRTUAL_ACCOUNT);
    const result = await provider.createVirtualAccount({
      reference: "PPC-STATIC-3",
      kind: "static",
      currency: "NGN",
      customerEmail: "support@acme.test",
      identity: { bvn: "12345678901" },
    });
    expect(result.outcome).toBe("success");
    if (result.outcome !== "success") return;
    // "N/A" must not become an unparseable date.
    expect(result.value.expiresAt).toBeNull();
    expect(transport.lastCall()!.body).toMatchObject({ is_permanent: true, bvn: "12345678901" });
  });

  it("refuses under the split structure, because splitting a virtual account is undocumented", async () => {
    /*
     * The most important refusal in the adapter.
     *
     * Split is documented on charges, not on virtual-account creation. A guessed
     * parameter would most likely be ignored silently, leaving every collection in
     * PulsePay's balance while the platform recorded each merchant as settled
     * directly — a compounding reconciliation failure that would take months to
     * notice.
     */
    const { provider } = build({ structure: "collection_subaccount_split" });
    const result = await provider.createVirtualAccount({
      reference: "PPC-INV-003",
      kind: "dynamic",
      currency: "NGN",
      expectedAmount: ngn("100.00"),
      customerEmail: "payer@example.test",
    });
    expect(result.outcome).toBe("error");
    if (result.outcome === "error") {
      expect(result.code).toBe("va_split_unconfirmed");
      expect(result.message).toMatch(/FLW-VA-SPLIT/);
    }
  });

  it("reports an unusable creation response rather than returning half an account", async () => {
    const { provider, transport } = build();
    transport.reply(200, { status: "success", data: { note: "no account number" } });
    const result = await provider.createVirtualAccount({
      reference: "PPC-INV-004",
      kind: "dynamic",
      currency: "NGN",
      expectedAmount: ngn("100.00"),
      customerEmail: "payer@example.test",
    });
    expect(result.outcome).toBe("error");
    if (result.outcome === "error") expect(result.code).toBe("provider_response_unusable");
  });

  it("treats a timeout while creating an account as indeterminate", async () => {
    // A duplicate account would give one payer two places to send money.
    const { provider, transport } = build();
    transport.failWith(timeoutError());
    const result = await provider.createVirtualAccount({
      reference: "PPC-INV-005",
      kind: "dynamic",
      currency: "NGN",
      expectedAmount: ngn("100.00"),
      customerEmail: "payer@example.test",
    });
    expect(result.outcome).toBe("indeterminate");
    if (result.outcome === "indeterminate") expect(result.reference).toBe("PPC-INV-005");
  });
});

describe("verifying a collection", () => {
  it("normalises a verified collection into PulsePay's domain", async () => {
    const { provider, transport } = build();
    transport.reply(200, DOC_VERIFIED_COLLECTION);
    const result = await provider.verifyCollectionByReference("PPC-INV-001");
    expect(result.outcome).toBe("success");
    if (result.outcome !== "success") return;

    const collection = result.value;
    expect(collection.status).toBe("successful");
    expect(collection.amount.minor).toBe(10_000);
    expect(collection.amountCharged?.minor).toBe(10_200);
    expect(collection.providerFee?.minor).toBe(200);
    expect(collection.method).toBe("bank_transfer");
    // The session reference is what a bank quotes in a dispute.
    expect(collection.providerSessionRef).toBe("100004260420103413157701995493");
  });

  it("treats an unreadable verification as unknown, not failed", async () => {
    /*
     * A verification we cannot parse is not a failed payment.
     *
     * Reporting failure would tell a customer their payment did not happen when the
     * money may be perfectly good — and would let the engine mark it failed
     * permanently. The result is a retryable error instead.
     */
    const { provider, transport } = build();
    transport.reply(200, { status: "success", data: { id: 1, currency: "NGN" } });
    const result = await provider.verifyCollectionByReference("PPC-INV-006");
    expect(result.outcome).toBe("error");
    if (result.outcome === "error") {
      expect(result.code).toBe("verification_unreadable");
      expect(result.retryable).toBe(true);
      expect(result.message).toMatch(/unknown, not failed/);
    }
  });

  it("skips unparseable rows in a list rather than aborting the sweep", async () => {
    // One malformed record must not hide every other discrepancy in the window.
    const { provider, transport } = build();
    transport.reply(200, {
      status: "success",
      data: [DOC_VERIFIED_COLLECTION.data, { id: 2, currency: "ZZZ" }],
    });
    const result = await provider.listCollections({
      from: new Date("2026-08-01"),
      to: new Date("2026-08-18"),
    });
    expect(result.outcome).toBe("success");
    if (result.outcome === "success") expect(result.value.items).toHaveLength(1);
  });
});

describe("webhook authentication", () => {
  it("accepts a delivery carrying the configured hash", () => {
    const { provider } = build();
    expect(
      provider.authenticateWebhook({
        headers: { "verif-hash": credentials.secretHash },
        rawBody: JSON.stringify(DOC_COLLECTION_WEBHOOK),
        parsedBody: DOC_COLLECTION_WEBHOOK,
      }),
    ).toEqual({ authenticated: true });
  });

  it("fails closed when the header is absent", () => {
    const { provider } = build();
    const result = provider.authenticateWebhook({
      headers: {},
      rawBody: "{}",
      parsedBody: {},
    });
    expect(result.authenticated).toBe(false);
  });

  it("fails closed when no secret is configured, rather than accepting anything", () => {
    const transport = createTransportDouble();
    const provider = new FlutterwaveProvider({
      credentials: { ...credentials, secretHash: null },
      settings: baseSettings,
      strategy: strategyFor("payout_subaccount_wallet"),
      egress: createEgressTransport(baseSettings, transport.fetch, false),
      fetchImpl: transport.fetch,
    });
    const result = provider.authenticateWebhook({
      headers: { "verif-hash": "anything" },
      rawBody: "{}",
      parsedBody: {},
    });
    expect(result.authenticated).toBe(false);
    if (!result.authenticated) expect(result.reason).toMatch(/not configured/);
  });

  it("rejects a wrong hash", () => {
    const { provider } = build();
    const result = provider.authenticateWebhook({
      headers: { "verif-hash": "not-the-hash" },
      rawBody: "{}",
      parsedBody: {},
    });
    expect(result.authenticated).toBe(false);
  });

  it("parses a collection event and keys deduplication on the transaction id", () => {
    /*
     * Not on tx_ref.
     *
     * A static virtual account returns the same tx_ref on every inflow, so
     * deduplicating on it would treat a merchant's second genuine payment as a
     * replay of the first and silently drop it.
     */
    const { provider } = build();
    const event = provider.parseWebhook({
      headers: {},
      rawBody: JSON.stringify(DOC_COLLECTION_WEBHOOK),
      parsedBody: DOC_COLLECTION_WEBHOOK,
    });
    expect(event.kind).toBe("collection.completed");
    expect(event.providerEventId).toBe("2028146660");
    expect(event.reference).toBe("PPC-INV-001");
    expect(event.providerEventId).not.toBe(event.reference);
  });

  it("carries the reported amount only as information", () => {
    // Present for logging and comparison. Never the basis for a credit.
    const { provider } = build();
    const event = provider.parseWebhook({
      headers: {},
      rawBody: "",
      parsedBody: DOC_COLLECTION_WEBHOOK,
    });
    expect(event.reportedAmount?.minor).toBe(10_000);
  });
});

describe("merchant provisioning", () => {
  it("creates a payout subaccount wallet and captures its MFB details", async () => {
    const { provider, transport } = build({ structure: "payout_subaccount_wallet" });
    transport.reply(200, DOC_PAYOUT_SUBACCOUNT);
    const result = await provider.provisionMerchant({
      businessPublicId: "bus_acme",
      legalName: "Acme Payments Ltd",
      email: "support@acme.test",
      country: "NG",
      currency: "NGN",
    });
    expect(result.outcome).toBe("success");
    if (result.outcome !== "success") return;
    expect(result.value.structure).toBe("payout_subaccount_wallet");
    expect(result.value.providerAccountRef).toBe("PSA99ED511CDC4837622");
    expect(result.value.providerNuban).toBe("9309258634");
    expect(result.value.providerBankName).toBe("Flutterwave MFB");
    // The barter id is the destination when funding the wallet wallet-to-wallet.
    expect(result.value.providerWalletRef).toBe("234000003482960");
  });

  it("refuses a non-NGN merchant under the NGN-only wallet structure", async () => {
    // A structural limit at the provider, not a configuration one.
    const { provider } = build({ structure: "payout_subaccount_wallet" });
    const result = await provider.provisionMerchant({
      businessPublicId: "bus_acme",
      legalName: "Acme Payments Ltd",
      email: "support@acme.test",
      country: "NG",
      currency: "USD",
    });
    expect(result.outcome).toBe("error");
    if (result.outcome === "error") {
      expect(result.code).toBe("structure_currency_unsupported");
      expect(result.message).toMatch(/NGN/);
    }
  });

  it("creates a collection subaccount when a settlement account is supplied", async () => {
    const { provider, transport } = build({ structure: "collection_subaccount_split" });
    transport.reply(200, DOC_COLLECTION_SUBACCOUNT);
    const result = await provider.provisionMerchant({
      businessPublicId: "bus_acme",
      legalName: "Acme Payments Ltd",
      email: "support@acme.test",
      country: "NG",
      currency: "NGN",
      settlementBankCode: "044",
      settlementAccountNumber: "0690000037",
      splitPercentageBp: 200,
    });
    expect(result.outcome).toBe("success");
    if (result.outcome !== "success") return;
    expect(result.value.providerAccountRef).toBe("RS_FB312AA6C2C84A13421F3079E714F2CB");
    // 200 basis points is 2%, sent as the fraction the provider expects.
    expect(transport.lastCall()!.body).toMatchObject({ split_type: "percentage", split_value: 0.02 });
  });

  it("refuses a collection subaccount with no settlement account", async () => {
    // Under that structure the merchant's bank account IS the settlement
    // destination, so a subaccount without one could never be paid.
    const { provider } = build({ structure: "collection_subaccount_split" });
    const result = await provider.provisionMerchant({
      businessPublicId: "bus_acme",
      legalName: "Acme Payments Ltd",
      email: "support@acme.test",
      country: "NG",
      currency: "NGN",
    });
    expect(result.outcome).toBe("error");
    if (result.outcome === "error") expect(result.code).toBe("settlement_account_required");
  });

  it("records a link under platform_of_record without calling the provider", async () => {
    // The row exists so "no provider account" is distinguishable from
    // "provisioning never ran".
    const { provider, transport } = build({ structure: "platform_of_record" });
    const result = await provider.provisionMerchant({
      businessPublicId: "bus_acme",
      legalName: "Acme Payments Ltd",
      email: "support@acme.test",
      country: "NG",
      currency: "NGN",
    });
    expect(result.outcome).toBe("success");
    expect(transport.calls).toHaveLength(0);
    if (result.outcome === "success") {
      expect(result.value.providerAccountRef).toBeNull();
      expect(result.value.capabilitySnapshot.holdsMerchantFunds).toBe(true);
    }
  });
});

describe("payouts", () => {
  it("reports payouts as unavailable until egress is confirmed", () => {
    // Checked before attempting, so a blocked payout is parked rather than failed.
    const { provider } = build({ whitelisted: false });
    const availability = provider.payoutAvailability();
    expect(availability.ready).toBe(false);
    expect(availability.blockedReason).toMatch(/FLW-EGRESS-IP/);
  });

  it("refuses to send when egress is not ready, without calling the provider", async () => {
    const { provider, transport } = build({ whitelisted: false });
    const result = await provider.createPayout({
      reference: "PPC-PO-1",
      amount: ngn("100.00"),
      destinationBankCode: "044",
      destinationAccountNumber: "0690000031",
    });
    expect(result.outcome).toBe("error");
    if (result.outcome === "error") expect(result.code).toBe("payout_egress_blocked");
    expect(transport.calls).toHaveLength(0);
  });

  it("sends when egress is confirmed, and reports queued rather than paid", async () => {
    const { provider, transport } = build({ whitelisted: true });
    transport.reply(200, DOC_TRANSFER_CREATED);
    const result = await provider.createPayout({
      reference: "PPC-PO-1",
      amount: ngn("100.00"),
      destinationBankCode: "044",
      destinationAccountNumber: "0690000031",
      sourceOfFunds: "PSA99ED511CDC4837622",
    });
    expect(result.outcome).toBe("success");
    if (result.outcome !== "success") return;
    // Initiation is never completion. "NEW" means queued.
    expect(result.value.status).toBe("queued");
    // actualDebit is not knowable from the create response, so it stays null rather
    // than being assumed equal to the requested amount.
    expect(result.value.actualDebit).toBeNull();
    // debit_subaccount is what stops one merchant's payout being funded from another's.
    expect(transport.lastCall()!.body).toMatchObject({
      debit_subaccount: "PSA99ED511CDC4837622",
    });
  });

  it("treats a timeout on a payout as indeterminate, never failed", async () => {
    const { provider, transport } = build({ whitelisted: true });
    transport.failWith(timeoutError());
    const result = await provider.createPayout({
      reference: "PPC-PO-2",
      amount: ngn("100.00"),
      destinationBankCode: "044",
      destinationAccountNumber: "0690000031",
    });
    expect(result.outcome).toBe("indeterminate");
    if (result.outcome === "indeterminate") expect(result.reference).toBe("PPC-PO-2");
  });

  it("treats an unreadable payout response as indeterminate", async () => {
    // A transfer may well exist. Reporting failure could leave a real payout invisible.
    const { provider, transport } = build({ whitelisted: true });
    transport.reply(200, { status: "success", data: { id: 1 } });
    const result = await provider.createPayout({
      reference: "PPC-PO-3",
      amount: ngn("100.00"),
      destinationBankCode: "044",
      destinationAccountNumber: "0690000031",
    });
    expect(result.outcome).toBe("indeterminate");
  });
});

describe("the sandbox funding simulator", () => {
  it("is refused outside sandbox", async () => {
    const { provider } = build({ settings: { environment: "production" } });
    const result = await provider.simulateFunding("PSA1", { minor: 100_000, currency: "NGN" });
    expect(result.outcome).toBe("error");
    if (result.outcome === "error") expect(result.code).toBe("simulation_not_permitted");
  });

  it("uses the provider's own documented facility in sandbox", async () => {
    // Using their simulator is not faking a payment; inventing one would be.
    const { provider, transport } = build({ settings: { environment: "sandbox" } });
    transport.reply(200, { status: "success", message: "Successfully funded NGN wallet." , data: {} });
    const result = await provider.simulateFunding("PSA1", { minor: 550_000, currency: "NGN" });
    expect(result.outcome).toBe("success");
    expect(transport.lastCall()!.url).toContain("/payout-subaccounts/PSA1/fund-account");
  });
});

describe("an unconfigured provider", () => {
  const provider = new UnconfiguredFlutterwaveProvider("sandbox", "No credentials.", [
    "COLLECT_FLW_SECRET_KEY",
  ]);

  it("claims no capabilities", () => {
    expect([...provider.capabilities()]).toEqual([]);
  });

  it("refuses every call with a named configuration error", async () => {
    for (const result of [
      await provider.createVirtualAccount({
        reference: "r",
        kind: "dynamic",
        currency: "NGN",
        customerEmail: "a@b.test",
      }),
      await provider.verifyCollectionByReference("r"),
      await provider.verifyCollectionByProviderId("1"),
      await provider.listCollections({ from: new Date(), to: new Date() }),
      await provider.provisionMerchant({
        businessPublicId: "b",
        legalName: "L",
        email: "a@b.test",
        country: "NG",
        currency: "NGN",
      }),
    ]) {
      expect(result.outcome).toBe("error");
      if (result.outcome === "error") {
        expect(result.code).toBe("provider_unconfigured");
        expect(result.message).toMatch(/COLLECT_FLW_SECRET_KEY/);
      }
    }
  });

  it("never authenticates a webhook", () => {
    expect(
      provider.authenticateWebhook({ headers: {}, rawBody: "", parsedBody: {} }).authenticated,
    ).toBe(false);
  });

  it("reports itself unconfigured and unreachable", async () => {
    const health = await provider.health();
    expect(health.configured).toBe(false);
    expect(health.reachable).toBe(false);
  });

  it("returns no synthetic success anywhere", async () => {
    // The property that matters: an unconfigured provider must be incapable of
    // making anything look like it worked.
    const result = await provider.createVirtualAccount({
      reference: "r",
      kind: "dynamic",
      currency: "NGN",
      customerEmail: "a@b.test",
    });
    expect(result.outcome).not.toBe("success");
  });
});

describe("every candidate structure stays representable", () => {
  it("declares whether it holds merchant funds", () => {
    // Not decoration: it decides whether the ledger tracks a payable PulsePay owes,
    // and it is the difference between a light and a heavy regulatory posture.
    const byKind = new Map(allStrategies().map((s) => [s.kind, s]));
    expect(byKind.get("collection_subaccount_split")!.holdsMerchantFunds).toBe(false);
    expect(byKind.get("payout_subaccount_wallet")!.holdsMerchantFunds).toBe(true);
    expect(byKind.get("platform_of_record")!.holdsMerchantFunds).toBe(true);
  });

  it("covers all three candidates, so the open question needs no migration", () => {
    expect(allStrategies().map((s) => s.kind).sort()).toEqual([
      "collection_subaccount_split",
      "payout_subaccount_wallet",
      "platform_of_record",
    ]);
  });

  it("names its currency limits", () => {
    const byKind = new Map(allStrategies().map((s) => [s.kind, s]));
    expect(byKind.get("payout_subaccount_wallet")!.supportedCurrencies).toEqual(["NGN"]);
    expect(byKind.get("collection_subaccount_split")!.supportedCurrencies).toBeNull();
  });
});
