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

const SRC = join(__dirname, "..", "..");
const read = (rel: string) => readFileSync(join(SRC, rel), "utf8");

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
    expect(providersFor("bank_credit")).toEqual(["psb"]);
    expect(providersFor("bills")).toEqual(["psb", "flutterwave"]);
    expect(providersFor("card_funding")).toEqual(["flutterwave"]);
    expect(providersFor("disbursement")).toEqual(["psb"]);
    expect(providersFor("card_issuing_usd")).toEqual(["swerv"]);
    expect(providersFor("card_issuing_ngn")).toEqual(["swerv"]);
  });

  it("lets a whole chain be reordered from configuration alone", () => {
    process.env.PROVIDER_BILLS = "flutterwave,psb";
    expect(providersFor("bills")).toEqual(["flutterwave", "psb"]);
    expect(primaryProviderFor("bills")).toBe("flutterwave");
    expect(fallbackProvidersFor("bills")).toEqual(["psb"]);
  });

  it("supports a single-provider chain, meaning no fallback", () => {
    process.env.PROVIDER_BILLS = "psb";
    expect(fallbackProvidersFor("bills")).toEqual([]);
  });

  it("rejects providers that do not implement card issuance", () => {
    process.env.PROVIDER_CARD_ISSUING_NGN = "psb";
    process.env.PROVIDER_CARD_ISSUING_USD = "swerv";
    expect(primaryProviderFor("card_issuing_ngn")).toBe("swerv");
    expect(primaryProviderFor("card_issuing_usd")).toBe("swerv");
    expect(console.error).toHaveBeenCalled();
  });

  it("maps a currency to its issuing capability", () => {
    expect(cardIssuingCapability("USD")).toBe("card_issuing_usd");
    expect(cardIssuingCapability("usd")).toBe("card_issuing_usd");
    expect(cardIssuingCapability("NGN")).toBe("card_issuing_ngn");
    expect(cardIssuingCapability("")).toBe("card_issuing_ngn");
  });

  it("drops an unknown provider name loudly instead of resolving it", () => {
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

  it("honours only legacy variables whose providers still implement the capability", () => {
    process.env.BILL_PROVIDER = "flutterwave";
    expect(providersFor("bills")).toEqual(["flutterwave"]);

    process.env.NGN_CARDS_VIA_9PSB = "true";
    expect(providersFor("card_issuing_ngn")).toEqual(["swerv"]);

    process.env.INBOUND_CREDIT_PROVIDER = "flutterwave";
    expect(providersFor("bank_credit")).toEqual(["flutterwave"]);
  });

  it("prefers the new capability var over the legacy one", () => {
    process.env.BILL_PROVIDER = "flutterwave";
    process.env.PROVIDER_BILLS = "psb";
    expect(providersFor("bills")).toEqual(["psb"]);
  });

  it("ignores every value of the retired NGN_CARDS_VIA_9PSB flag", () => {
    for (const v of ["true", "TRUE", "1", "yes", "on", " true", ""]) {
      process.env.NGN_CARDS_VIA_9PSB = v;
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
    expect(code).not.toMatch(/\bMODE\b/);
    expect(code).toContain("runProviderChain");
    expect(code).toContain('capability: "bills"');
  });

  it("bills.ts keeps the exact safety predicate", () => {
    const code = codeOnly(read("bills.ts"));
    expect(code).toContain('canFallBack: (result) => result.status === "unconfigured"');
  });

  it("the routes layer resolves the card issuer by capability, not by vendor", () => {
    const code = codeOnly(read("routes/routes.ts"));
    for (const call of ["createCustomer", "verifyCustomerAddress", "getCustomer"]) {
      expect(
        code,
        `routes.ts calls ${call} on a vendor module directly — go through cards/issuer.ts`,
      ).not.toMatch(new RegExp(`\\b(psb|swerv|flutterwave|vtpass)\\.${call}\\(`));
    }

    expect(code).toMatch(/\b(cardIssuer|cardKycSync)\./);
    expect(code).toContain("cardIssuer.cardIssuingConfigured(");
  });

  it("the KYC sync reaches the issuer by capability and never names a vendor", () => {
    const code = codeOnly(read("cards/kycSync.ts"));
    expect(code).toContain("cardIssuerFor(");
    expect(code).toContain("cardIssuingConfigured(");
    expect(code).not.toMatch(/"swerv"/);
    expect(code).not.toMatch(/"psb"/);
  });

  it("card routing returns any registered provider, not a two-vendor union", () => {
    const code = codeOnly(read("cards/provider-routing.ts"));
    expect(code).toContain("ProviderName");
    expect(code).not.toMatch(/:\s*"[a-z]+"\s*\|\s*"[a-z]+"/);
  });
});

describe("provider names are validated against the closed union", () => {
  it("knows exactly the provider names that may be configured", () => {
    expect([...KNOWN_PROVIDER_NAMES].sort()).toEqual(["flutterwave", "mock", "psb", "swerv"].sort());
    expect(KNOWN_PROVIDER_NAMES).not.toContain("vtpass");
  });

  it("ignores the retired vtpass name for every capability", () => {
    const before = process.env.PROVIDER_DISBURSEMENT;
    try {
      process.env.PROVIDER_DISBURSEMENT = "vtpass";
      expect(providersFor("disbursement")).toEqual(["psb"]);
      process.env.PROVIDER_DISBURSEMENT = "vtpass,psb";
      expect(providersFor("disbursement")).toEqual(["psb"]);
    } finally {
      if (before === undefined) delete process.env.PROVIDER_DISBURSEMENT;
      else process.env.PROVIDER_DISBURSEMENT = before;
    }
  });

  it("no longer accepts vtpass in the bills chain", () => {
    const before = process.env.PROVIDER_BILLS;
    try {
      process.env.PROVIDER_BILLS = "vtpass,psb";
      expect(providersFor("bills")).toEqual(["psb"]);
      process.env.PROVIDER_BILLS = "vtpass";
      expect(providersFor("bills")).toEqual([...CAPABILITY_DEFAULTS.bills]);
      expect(providersFor("bills")).not.toContain("vtpass");
    } finally {
      if (before === undefined) delete process.env.PROVIDER_BILLS;
      else process.env.PROVIDER_BILLS = before;
    }
  });

  it("does not let the legacy BILL_PROVIDER=vtpass pin the chain", () => {
    const beforeChain = process.env.PROVIDER_BILLS;
    const beforeLegacy = process.env.BILL_PROVIDER;
    try {
      delete process.env.PROVIDER_BILLS;
      process.env.BILL_PROVIDER = "vtpass";
      expect(providersFor("bills")).toEqual([...CAPABILITY_DEFAULTS.bills]);
    } finally {
      if (beforeChain === undefined) delete process.env.PROVIDER_BILLS;
      else process.env.PROVIDER_BILLS = beforeChain;
      if (beforeLegacy === undefined) delete process.env.BILL_PROVIDER;
      else process.env.BILL_PROVIDER = beforeLegacy;
    }
  });

  it("every capability has an env var and a default", () => {
    for (const c of Object.keys(CAPABILITY_ENV_KEYS) as Capability[]) {
      expect(CAPABILITY_ENV_KEYS[c], c).toMatch(/^PROVIDER_/);
      expect(CAPABILITY_DEFAULTS[c].length, c).toBeGreaterThan(0);
    }
  });
});
