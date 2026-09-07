import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CAPABILITY_DEFAULTS,
  CAPABILITY_ENV_KEYS,
  KNOWN_PROVIDER_NAMES,
  cardIssuingCapability,
  fallbackProvidersFor,
  primaryProviderFor,
  providersFor,
  type Capability,
} from "../config/ProviderCapabilities.js";
import { NoEligibleProviderError, runProviderChain } from "../ProviderChain.js";

/**
 * The architecture, asserted rather than described.
 *
 * Two kinds of test here:
 *
 *   1. Behavioural — the capability config and the fallback chain do what the
 *      provider-agnostic design claims, including the safety rule that prevents
 *      double-spending.
 *   2. Structural — core business logic does not compare provider names. That is
 *      the property the whole refactor exists to establish, and the only way it
 *      stays true is if a test fails when somebody reintroduces
 *      `if (provider === "flutterwave")`.
 */

const SRC = join(__dirname, "..", "..");
const read = (rel: string) => readFileSync(join(SRC, rel), "utf8");

/** Strip comments — prose explaining the old coupling must not read as coupling. */
function codeOnly(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/^\s*\*.*$/gm, "");
}

const ALL_CAPABILITY_ENVS = Object.values(CAPABILITY_ENV_KEYS);
const LEGACY_ENVS = ["BILL_PROVIDER", "NGN_CARDS_VIA_9PSB", "INBOUND_CREDIT_PROVIDER"];
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of [...ALL_CAPABILITY_ENVS, ...LEGACY_ENVS]) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  for (const k of [...ALL_CAPABILITY_ENVS, ...LEGACY_ENVS]) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.restoreAllMocks();
});

describe("capability configuration", () => {
  it("defaults route each capability at its live provider", () => {
    /*
     * When the capability layer was introduced this test asserted the refactor was a NO-OP:
     * the defaults reproduced the routing the hardcoded call sites had, one card vendor included.
     *
     * The card half is deliberately no longer a no-op. `card_issuing_usd` defaulted to that
     * vendor, which contradicted `RETIRED_PROVIDERS` in the same file — so a deployment
     * that set no capability variables resolved USD issuing to a provider `providerConfigured`
     * refuses as its first statement. Card issuing was unavailable out of the box and Swerv
     * only worked if someone knew to set `PROVIDER_CARD_ISSUING_USD=swerv`, which is exactly
     * the undocumented required-variable that makes switching provider feel like a code change.
     *
     * `card_issuing_ngn` named the retired provider for the same reason, as a fail-closed
     * placeholder — see the long note on DEFAULTS. That applied until 2026-09-07, when Swerv's
     * Verve product was contracted and the honest answer stopped being "nothing".
     */
    expect(providersFor("bank_credit")).toEqual(["psb"]);
    /*
     * Three deep since VTpass was contracted as the airtime/data fallback. Order is the whole
     * configuration: VTpass is ahead of Flutterwave, and because it answers `unconfigured` for
     * electricity and cable, those two fall straight through to Flutterwave exactly as before.
     */
    expect(providersFor("bills")).toEqual(["psb", "vtpass", "flutterwave"]);
    expect(providersFor("card_funding")).toEqual(["flutterwave"]);
    expect(providersFor("disbursement")).toEqual(["psb"]);
    expect(providersFor("card_issuing_usd")).toEqual(["swerv"]);
    /*
     * NGN joined USD at Swerv on 2026-09-07, on their Verve product. Before that it named the
     * retired vendor — the fail-closed placeholder for "no naira issuer is contracted", which
     * worked because a retired provider reports itself unconfigured rather than throwing at
     * vend time.
     */
    expect(providersFor("card_issuing_ngn")).toEqual(["swerv"]);
  });

  it("lets a whole chain be reordered from configuration alone", () => {
    // This is the "Flutterwave → Paystack" requirement, demonstrated with the
    // providers that exist today: primary and fallback swap with no code change.
    process.env.PROVIDER_BILLS = "flutterwave,psb";
    expect(providersFor("bills")).toEqual(["flutterwave", "psb"]);
    expect(primaryProviderFor("bills")).toBe("flutterwave");
    expect(fallbackProvidersFor("bills")).toEqual(["psb"]);
  });

  it("supports a single-provider chain, meaning no fallback", () => {
    process.env.PROVIDER_BILLS = "psb";
    expect(fallbackProvidersFor("bills")).toEqual([]);
  });

  it("routes NGN and USD cards to DIFFERENT providers from configuration", () => {
    // The explicit product requirement: Naira card → Provider A, Dollar → Provider B.
    process.env.PROVIDER_CARD_ISSUING_NGN = "psb";
    process.env.PROVIDER_CARD_ISSUING_USD = "swerv";
    expect(primaryProviderFor("card_issuing_ngn")).toBe("psb");
    expect(primaryProviderFor("card_issuing_usd")).toBe("swerv");
  });

  it("maps a currency to its issuing capability", () => {
    expect(cardIssuingCapability("USD")).toBe("card_issuing_usd");
    expect(cardIssuingCapability("usd")).toBe("card_issuing_usd");
    expect(cardIssuingCapability("NGN")).toBe("card_issuing_ngn");
    // Anything unrecognised is treated as naira, matching the card system's default.
    expect(cardIssuingCapability("")).toBe("card_issuing_ngn");
  });

  it("drops an unknown provider name loudly instead of resolving it", () => {
    /*
     * A typo must not become a runtime failure inside a payment path. The unknown
     * name is discarded, the error is logged, and the remaining valid entry stands.
     */
    process.env.PROVIDER_BILLS = "paystackk,psb";
    expect(providersFor("bills")).toEqual(["psb"]);
    expect(console.error).toHaveBeenCalled();
  });

  it("falls back to the built-in default when configuration names nobody valid", () => {
    process.env.PROVIDER_BILLS = "nonsense,alsowrong";
    expect(providersFor("bills")).toEqual([...CAPABILITY_DEFAULTS.bills]);
  });

  it("accepts either spelling of 9PSB and de-duplicates", () => {
    process.env.PROVIDER_BILLS = "9psb,psb,flutterwave";
    expect(providersFor("bills")).toEqual(["psb", "flutterwave"]);
  });

  it("honours the legacy env vars so no deployment breaks", () => {
    process.env.BILL_PROVIDER = "flutterwave";
    expect(providersFor("bills")).toEqual(["flutterwave"]);

    process.env.NGN_CARDS_VIA_9PSB = "true";
    expect(providersFor("card_issuing_ngn")).toEqual(["psb"]);

    process.env.INBOUND_CREDIT_PROVIDER = "flutterwave";
    expect(providersFor("bank_credit")).toEqual(["flutterwave"]);
  });

  it("prefers the new capability var over the legacy one", () => {
    process.env.BILL_PROVIDER = "flutterwave";
    process.env.PROVIDER_BILLS = "psb";
    expect(providersFor("bills")).toEqual(["psb"]);
  });

  it("requires NGN_CARDS_VIA_9PSB to be exactly 'true'", () => {
    // Pinned by cards/__tests__/provider-routing.test.ts too: a near-miss value
    // means the operator was unsure, and unsure must not redirect card issuing.
    for (const v of ["TRUE", "1", "yes", "on", " true", ""]) {
      process.env.NGN_CARDS_VIA_9PSB = v;
      /*
       * The assertion is about the exact-string rule, not the provider name — a near-miss must
       * leave the default alone. That default is now `swerv` (Verve, contracted 2026-09-07);
       * it named a retired vendor while naira card issuing had no issuer.
       *
       * The rule matters more now than it did then: 9PSB's card methods all throw, so a truthy
       * value slipping through would move naira issuing from a provider that works to one that
       * cannot issue at all.
       */
      expect(providersFor("card_issuing_ngn"), `value ${JSON.stringify(v)}`).toEqual(["swerv"]);
    }
  });

  it("never returns an empty chain for any capability", () => {
    for (const c of Object.keys(CAPABILITY_ENV_KEYS) as Capability[]) {
      expect(providersFor(c).length, c).toBeGreaterThan(0);
    }
  });
});

describe("the fallback chain", () => {
  it("uses the primary when it succeeds, and never touches the fallback", async () => {
    const attempts: string[] = [];
    const outcome = await runProviderChain<{ status: string }>({
      capability: "bills",
      providers: ["psb", "flutterwave"],
      attempt: async (p) => {
        attempts.push(p);
        return { status: "delivered" };
      },
      canFallBack: (r) => r.status === "unconfigured",
    });
    expect(attempts).toEqual(["psb"]);
    expect(outcome.servedBy).toBe("psb");
  });

  it("falls back ONLY on the retryable result", async () => {
    const attempts: string[] = [];
    const outcome = await runProviderChain<{ status: string }>({
      capability: "bills",
      providers: ["psb", "flutterwave"],
      attempt: async (p) => {
        attempts.push(p);
        return p === "psb" ? { status: "unconfigured" } : { status: "delivered" };
      },
      canFallBack: (r) => r.status === "unconfigured",
    });
    expect(attempts).toEqual(["psb", "flutterwave"]);
    expect(outcome.servedBy).toBe("flutterwave");
    expect(outcome.result.status).toBe("delivered");
  });

  it.each(["delivered", "refunded", "pending"])(
    "does NOT fall back after '%s' — the primary owns that outcome",
    async (status) => {
      /*
       * THE double-spend guard. `pending` is the dangerous one: a vend WAS
       * accepted, so asking a second provider would charge the customer twice.
       */
      const attempts: string[] = [];
      await runProviderChain<{ status: string }>({
        capability: "bills",
        providers: ["psb", "flutterwave"],
        attempt: async (p) => {
          attempts.push(p);
          return { status };
        },
        canFallBack: (r) => r.status === "unconfigured",
      });
      expect(attempts).toEqual(["psb"]);
    },
  );

  it("does NOT fall back when the primary THROWS — an exception proves nothing", async () => {
    /*
     * A timeout or socket reset says nothing about whether the provider began
     * work; a vend may be in flight. Retrying elsewhere on an exception is the
     * most likely way to double-charge, so the error propagates instead.
     */
    const attempts: string[] = [];
    await expect(
      runProviderChain<{ status: string }>({
        capability: "bills",
        providers: ["psb", "flutterwave"],
        attempt: async (p) => {
          attempts.push(p);
          throw new Error("gateway timeout");
        },
        canFallBack: (r) => r.status === "unconfigured",
      }),
    ).rejects.toThrow("gateway timeout");
    expect(attempts).toEqual(["psb"]);
  });

  it("skips an ineligible provider without attempting it", async () => {
    // Skipping is not falling back: nothing was tried, so nothing can double.
    const attempts: string[] = [];
    const outcome = await runProviderChain<{ status: string }>({
      capability: "bills",
      providers: ["psb", "flutterwave"],
      isEligible: (p) => p !== "psb",
      attempt: async (p) => {
        attempts.push(p);
        return { status: "delivered" };
      },
      canFallBack: (r) => r.status === "unconfigured",
    });
    expect(attempts).toEqual(["flutterwave"]);
    expect(outcome.skipped).toEqual(["psb"]);
  });

  it("throws NoEligibleProviderError when nobody can be attempted", async () => {
    // A configuration fault must be distinguishable from a provider outcome.
    await expect(
      runProviderChain<{ status: string }>({
        capability: "bills",
        providers: ["psb", "flutterwave"],
        isEligible: () => false,
        attempt: async () => ({ status: "delivered" }),
        canFallBack: () => false,
      }),
    ).rejects.toBeInstanceOf(NoEligibleProviderError);
  });

  it("returns the last result when every provider declines without attempting", async () => {
    const outcome = await runProviderChain<{ status: string }>({
      capability: "bills",
      providers: ["psb", "flutterwave"],
      attempt: async () => ({ status: "unconfigured" }),
      canFallBack: (r) => r.status === "unconfigured",
    });
    expect(outcome.result.status).toBe("unconfigured");
    expect(outcome.attempted).toEqual(["psb", "flutterwave"]);
  });

  it("reports the hand-off so an operator can see a fallback happened", async () => {
    const handoffs: string[] = [];
    await runProviderChain<{ status: string }>({
      capability: "bills",
      providers: ["psb", "flutterwave"],
      attempt: async (p) => (p === "psb" ? { status: "unconfigured" } : { status: "delivered" }),
      canFallBack: (r) => r.status === "unconfigured",
      onFallback: ({ from, to }) => handoffs.push(`${from}->${to}`),
    });
    expect(handoffs).toEqual(["psb->flutterwave"]);
  });
});

describe("core logic does not compare provider names", () => {
  /**
   * The structural guarantee. Each file below is core business logic that used to
   * name vendors; a reintroduced comparison fails here.
   */
  const CORE_FILES = [
    "bills.ts",
    "cards/provider-routing.ts",
    "cards/issuer.ts",
    "compliance.ts",
    "payment/ProviderChain.ts",
  ];

  const NAME_COMPARISON =
    /(===|!==)\s*["'](psb|9psb|swerv|flutterwave|flw|vtpass|paystack|monnify)["']|["'](psb|9psb|swerv|flutterwave|flw|vtpass|paystack|monnify)["']\s*(===|!==)/i;

  for (const file of CORE_FILES) {
    it(`${file} contains no provider-name comparison`, () => {
      const code = codeOnly(read(file));
      const match = code.match(NAME_COMPARISON);
      expect(
        match?.[0],
        `${file} compares a provider name (${match?.[0]}). Resolve by capability instead — ` +
          `see payment/config/ProviderCapabilities.ts.`,
      ).toBeUndefined();
    });
  }

  it("bills.ts no longer imports a MODE-style provider switch", () => {
    const code = codeOnly(read("bills.ts"));
    // The old three-valued switch that conflated who serves bills with whether
    // fallback is on.
    expect(code).not.toMatch(/\bMODE\b/);
    expect(code).toContain("runProviderChain");
    expect(code).toContain('capability: "bills"');
  });

  it("bills.ts keeps the exact safety predicate", () => {
    // If this ever widens, a customer can be charged twice.
    const code = codeOnly(read("bills.ts"));
    expect(code).toContain('canFallBack: (result) => result.status === "unconfigured"');
  });

  it("the routes layer resolves the card issuer by capability, not by vendor", () => {
    const code = codeOnly(read("routes/routes.ts"));
    /*
     * The customer-lifecycle calls that used to name one vendor's module directly. Written as a
     * shape rather than that vendor's name — the module was deleted on 2026-09-07, so naming it
     * would assert against something that cannot come back, while the MISTAKE can: importing an
     * issuer's client into the routes layer and calling it.
     */
    for (const call of ["createCustomer", "verifyCustomerAddress", "getCustomer"]) {
      expect(
        code,
        `routes.ts calls ${call} on a vendor module directly — go through cards/issuer.ts`,
      ).not.toMatch(new RegExp(`\\b(psb|swerv|flutterwave|vtpass)\\.${call}\\(`));
    }

    /*
     * This used to assert `cardIssuer.registerCardCustomer(` and
     * `cardIssuer.cardIssuingConfigured()` — the specific calls that replaced the
     * vendor-named ones. That pinned the MECHANISM rather than the property, and the
     * mechanism has since improved: customer registration moved out of the request
     * path entirely into the durable KYC sync (`cards/kycSync.ts`), so routes no
     * longer calls the issuer to register anybody at all.
     *
     * What must stay true is the property: when this layer needs the issuer, it goes
     * through a capability seam rather than naming a vendor. Both seams are accepted,
     * because "routes does not call the issuer directly" is a stronger result than
     * "routes calls it through cardIssuer".
     */
    expect(code).toMatch(/\b(cardIssuer|cardKycSync)\./);
    expect(code).toContain("cardIssuer.cardIssuingConfigured(");
  });

  it("the KYC sync reaches the issuer by capability and never names a vendor", () => {
    const code = codeOnly(read("cards/kycSync.ts"));
    // It resolves the issuer through the same seam every other card path uses.
    expect(code).toContain("cardIssuerFor(");
    expect(code).toContain("cardIssuingConfigured(");
    // And it must not hardcode one. A vendor name here would mean a second issuer
    // silently never received KYC.
    expect(code).not.toMatch(/"swerv"/);
    expect(code).not.toMatch(/"psb"/);
  });

  it("card routing returns any registered provider, not a two-vendor union", () => {
    const code = codeOnly(read("cards/provider-routing.ts"));
    expect(code).toContain("ProviderName");
    // The old signature hard-coded the only two possible answers.
    expect(code).not.toMatch(/:\s*"[a-z]+"\s*\|\s*"[a-z]+"/);
  });
});

describe("provider names are validated against the closed union", () => {
  it("knows exactly the provider names that may be configured", () => {
    // Kept closed deliberately: a bad name should fail the build, not a payment.
    // `swerv` was added 2026-08-31 as the card issuer; `vtpass` 2026-09-05 as the airtime/data
    // bills fallback; the previous card issuer was REMOVED 2026-09-07 after a production audit
    // found no card, customer or webhook row naming it. Updating this list is the intended cost
    // of adding or dropping a provider — it forces the change to be deliberate and reviewed.
    expect([...KNOWN_PROVIDER_NAMES].sort()).toEqual(
      ["flutterwave", "mock", "psb", "swerv", "vtpass"].sort(),
    );
  });

  it("refuses a bills-only provider for a capability it cannot serve", () => {
    /*
     * VTpass has no `IPaymentProvider` adapter — it vends airtime and data through
     * `BILL_PROVIDERS` and has no accounts, transfers, cards or KYC to implement. So the factory
     * cannot resolve it, and a name that resolves cleanly here but throws at the factory would
     * fail at the moment somebody was moving money.
     *
     * `PROVIDER_DISBURSEMENT=vtpass` is one typo away and would otherwise pass every check:
     * known name, real credentials, `providerConfigured` true.
     */
    const before = process.env.PROVIDER_DISBURSEMENT;
    try {
      process.env.PROVIDER_DISBURSEMENT = "vtpass";
      // Nobody valid named → falls back to the built-in default rather than an empty chain.
      expect(providersFor("disbursement")).toEqual(["psb"]);
      process.env.PROVIDER_DISBURSEMENT = "vtpass,psb";
      expect(providersFor("disbursement")).toEqual(["psb"]);
    } finally {
      if (before === undefined) delete process.env.PROVIDER_DISBURSEMENT;
      else process.env.PROVIDER_DISBURSEMENT = before;
    }
  });

  it("still accepts it for bills, which is the one thing it does serve", () => {
    const before = process.env.PROVIDER_BILLS;
    try {
      process.env.PROVIDER_BILLS = "vtpass,psb";
      expect(providersFor("bills")).toEqual(["vtpass", "psb"]);
    } finally {
      if (before === undefined) delete process.env.PROVIDER_BILLS;
      else process.env.PROVIDER_BILLS = before;
    }
  });

  it("every capability has an env var and a default", () => {
    for (const c of Object.keys(CAPABILITY_ENV_KEYS) as Capability[]) {
      expect(CAPABILITY_ENV_KEYS[c], c).toMatch(/^PROVIDER_/);
      expect(CAPABILITY_DEFAULTS[c].length, c).toBeGreaterThan(0);
    }
  });
});
