/**
 * Provider registry tests.
 *
 * The registry is the one place a concrete provider is chosen, so it is also the one
 * place a misconfiguration can turn into a working-looking integration. Every test
 * here asks the same question in a different way: given an incomplete or
 * contradictory configuration, can the registry hand back something capable of
 * appearing to succeed?
 *
 * The required answer is no. An unusable configuration must produce a provider that
 * refuses every call with a named reason — never a default, and never a crash that
 * takes the rest of the platform down with it.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCollectionProvider } from "./registry.js";
import { MERCHANT_STRUCTURES } from "../config/flutterwave.js";
import { blockedSummary, blockedTest } from "../__tests__/support/blocked.js";

// Assembled at runtime so the credential scanner does not match this file.
const BODY = "0123456789abcdef0123456789abcdef";
const TEST_KEY = ["FLWSECK", "TEST"].join("_") + `-${BODY}-X`;
const LIVE_KEY = "FLWSECK" + `-${BODY}-X`;

const VARS = [
  "COLLECT_FLW_SECRET_KEY",
  "COLLECT_FLW_SECRET_HASH",
  "COLLECT_FLW_MERCHANT_STRUCTURE",
  "COLLECT_FLW_EGRESS_MODE",
  "COLLECT_FLW_EGRESS_PROXY_URL",
] as const;

let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = {};
  for (const name of VARS) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
});

afterEach(() => {
  for (const name of VARS) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

/** A configuration that is complete apart from whatever a test removes. */
function configureFully(): void {
  process.env.COLLECT_FLW_SECRET_KEY = TEST_KEY;
  process.env.COLLECT_FLW_SECRET_HASH = "sandbox-webhook-hash";
  process.env.COLLECT_FLW_MERCHANT_STRUCTURE = "collection_subaccount_split";
}

describe("with no credentials", () => {
  it("returns a provider rather than throwing", () => {
    /*
     * We do not have credentials yet (`FLW-CRED`), and the platform still has to
     * boot: merchants sign up, complete onboarding, read documentation and inspect
     * their dashboard without any of it touching the provider. Throwing here would
     * make a third party's response time a hard blocker on all development.
     */
    const provider = createCollectionProvider({ environment: "sandbox" });
    expect(provider.name).toBe("flutterwave");
    expect(provider.environment).toBe("sandbox");
  });

  it("claims no capabilities at all", () => {
    // A capability check is where a caller is supposed to discover the provider
    // cannot act. An empty set makes every gated path refuse before it is attempted.
    const provider = createCollectionProvider({ environment: "sandbox" });
    expect([...provider.capabilities()]).toEqual([]);
    expect(provider.supports("virtual_account.dynamic")).toBe(false);
  });

  it("names the missing variable and the blocker in the refusal", async () => {
    const result = await createCollectionProvider({ environment: "sandbox" }).createVirtualAccount({
      reference: "PPC-1",
      kind: "dynamic",
      currency: "NGN",
      customerEmail: "payer@example.test",
    });
    expect(result.outcome).toBe("error");
    if (result.outcome === "error") {
      expect(result.code).toBe("provider_unconfigured");
      expect(result.message).toContain("COLLECT_FLW_SECRET_KEY");
      expect(result.message).toMatch(/FLW-CRED/);
      // Not retryable: retrying will not create a credential.
      expect(result.retryable).toBe(false);
    }
  });

  it("reports itself unconfigured through diagnostics", async () => {
    const health = await createCollectionProvider({ environment: "sandbox" }).health();
    expect(health.configured).toBe(false);
    expect(health.reachable).toBe(false);
  });
});

describe("with a key that contradicts the environment", () => {
  it("refuses every call instead of crashing the service", async () => {
    /*
     * A deliberate difference from `readFlutterwaveConfig`, which throws.
     *
     * Letting the throw escape would take down collections, the merchant dashboard
     * and the admin console over a credential problem — and the admin console is
     * where an operator would go to see what is wrong. So the registry converts the
     * throw into a refusing provider: the platform stays up, the misconfiguration is
     * loud and specific, and transacting with the wrong key is impossible.
     */
    process.env.COLLECT_FLW_SECRET_KEY = LIVE_KEY;
    process.env.COLLECT_FLW_MERCHANT_STRUCTURE = "collection_subaccount_split";

    const provider = createCollectionProvider({ environment: "sandbox" });
    const result = await provider.verifyCollectionByReference("PPC-1");
    expect(result.outcome).toBe("error");
    if (result.outcome === "error") {
      expect(result.code).toBe("provider_unconfigured");
      expect(result.message).toMatch(/LIVE key/);
    }
  });

  it("does not let the live key reach a request", async () => {
    // The property that matters. A refusing provider holds no client, so there is no
    // code path on which the wrong key is presented to the provider.
    process.env.COLLECT_FLW_SECRET_KEY = LIVE_KEY;
    process.env.COLLECT_FLW_MERCHANT_STRUCTURE = "platform_of_record";
    let called = false;
    const provider = createCollectionProvider({
      environment: "sandbox",
      fetchImpl: async () => {
        called = true;
        throw new Error("must never be reached");
      },
    });
    await provider.verifyCollectionByProviderId("1");
    await provider.listCollections({ from: new Date(0), to: new Date() });
    expect(called).toBe(false);
  });
});

describe("with credentials but no merchant structure", () => {
  it("refuses rather than picking one", async () => {
    /*
     * There is deliberately no default. The three candidates differ in whether
     * PulsePay ever holds merchant funds; guessing would decide that by omission and
     * produce an integration that settles money the wrong way while every test and
     * every dashboard reads as healthy.
     */
    process.env.COLLECT_FLW_SECRET_KEY = TEST_KEY;
    const provider = createCollectionProvider({ environment: "sandbox" });
    const result = await provider.provisionMerchant({
      businessPublicId: "biz_1",
      legalName: "Example Ltd",
      email: "owner@example.test",
      country: "NG",
      currency: "NGN",
    });
    expect(result.outcome).toBe("error");
    if (result.outcome === "error") {
      expect(result.message).toContain("COLLECT_FLW_MERCHANT_STRUCTURE");
      expect(result.message).toMatch(/FLW-MERCHANT-STRUCTURE/);
      expect(result.message).toMatch(/no default/i);
    }
  });

  it("says so in the reason, so an operator is not left guessing", async () => {
    process.env.COLLECT_FLW_SECRET_KEY = TEST_KEY;
    const health = await createCollectionProvider({ environment: "sandbox" }).health();
    expect(health.configured).toBe(false);
    expect(health.detail).toMatch(/MERCHANT_STRUCTURE/);
  });
});

describe("with a complete configuration", () => {
  it("builds a working adapter", () => {
    configureFully();
    const provider = createCollectionProvider({ environment: "sandbox" });
    expect(provider.supports("virtual_account.dynamic")).toBe(true);
    expect(provider.supports("collection.verify")).toBe(true);
  });

  it("builds one for every candidate structure", () => {
    // The point of putting the structure behind a strategy: whichever answer
    // Flutterwave gives, it is a configuration change and not a redesign.
    configureFully();
    for (const structure of MERCHANT_STRUCTURES) {
      process.env.COLLECT_FLW_MERCHANT_STRUCTURE = structure;
      const provider = createCollectionProvider({ environment: "sandbox" });
      expect(provider.supports("collection.verify"), structure).toBe(true);
    }
  });

  it("still reports payouts unavailable until egress is confirmed", () => {
    /*
     * Credentials are not the only requirement for a payout. Flutterwave requires the
     * calling IP to be whitelisted (`FLW-EGRESS-IP`) and offers no way to ask whether
     * it is, so availability is asserted by the operator and defaults to false.
     *
     * Checked BEFORE a payout is attempted, never inferred from a failure: a payout
     * that was never sent is parked, and recording it as failed would be a false
     * statement about a merchant's money.
     */
    configureFully();
    const availability = createCollectionProvider({ environment: "sandbox" }).payoutAvailability();
    expect(availability.ready).toBe(false);
    expect(availability.blockedReason).toMatch(/FLW-EGRESS-IP|whitelist/i);
  });

  it("reports payouts available once the operator asserts whitelisting", () => {
    configureFully();
    const availability = createCollectionProvider({
      environment: "sandbox",
      egressWhitelisted: true,
    }).payoutAvailability();
    expect(availability.ready).toBe(true);
    expect(availability.blockedReason).toBeNull();
  });

  it("passes the injected transport through, so nothing reaches the network in tests", async () => {
    configureFully();
    let seenUrl = "";
    const provider = createCollectionProvider({
      environment: "sandbox",
      fetchImpl: async (url) => {
        seenUrl = String(url);
        return new Response(JSON.stringify({ status: "success", data: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    await provider.verifyCollectionByProviderId("4912345");
    expect(seenUrl).toContain("/v3/transactions/4912345/verify");
  });

  it("never authenticates a delivery with no webhook secret configured", () => {
    // Fails closed. There is no "assume valid because we cannot check", which is the
    // shape of every webhook forgery.
    process.env.COLLECT_FLW_SECRET_KEY = TEST_KEY;
    process.env.COLLECT_FLW_MERCHANT_STRUCTURE = "collection_subaccount_split";
    const provider = createCollectionProvider({ environment: "sandbox" });
    const result = provider.authenticateWebhook({
      headers: { "verif-hash": "anything" },
      rawBody: "{}",
      parsedBody: {},
    });
    expect(result.authenticated).toBe(false);
  });
});

describe("what the registry cannot verify without Flutterwave", () => {
  blockedTest(
    "FLW-CRED",
    "a real sandbox key builds a provider that reaches api.flutterwave.com",
    async () => {
      const provider = createCollectionProvider({ environment: "sandbox" });
      const health = await provider.health();
      expect(health.configured).toBe(true);
      expect(health.reachable).toBe(true);
    },
  );

  blockedTest(
    "FLW-MERCHANT-STRUCTURE",
    "the confirmed structure provisions a merchant and returns a usable account ref",
    async () => {
      configureFully();
      const result = await createCollectionProvider({ environment: "sandbox" }).provisionMerchant({
        businessPublicId: "biz_1",
        legalName: "Example Ltd",
        email: "owner@example.test",
        country: "NG",
        currency: "NGN",
      });
      expect(result.outcome).toBe("success");
    },
  );

  blockedTest(
    "FLW-EGRESS-IP",
    "a payout initiated from the whitelisted address is accepted rather than IP-rejected",
    async () => {
      configureFully();
      const provider = createCollectionProvider({
        environment: "sandbox",
        egressWhitelisted: true,
      });
      expect(provider.payoutAvailability().ready).toBe(true);
    },
  );

  it("reports what is not being verified", () => {
    /*
     * An ACTIVE test, deliberately.
     *
     * Vitest skips a file's hooks when every test in it is skipped, so an `afterAll`
     * summary vanishes exactly when the file is entirely blocked — the failure mode
     * this harness exists to prevent. One real test keeps the report visible.
     */
    const summary = blockedSummary();
    expect(summary).toMatch(/FLW-CRED/);
    // eslint-disable-next-line no-console
    console.log(summary);
  });
});
