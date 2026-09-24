import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

import { mapSwervCardStatus } from "../../payment/adapters/swerv/status.js";
import { classifyProviderIssuanceStatus, normalizeProviderCardStatus } from "../status.js";
import { mockCardsAllowedIn, mockCardsRefusedIn } from "../../env.js";

const SRC = path.join(__dirname, "..", "..");

function code(rel: string): string {
  return fs
    .readFileSync(path.join(SRC, rel), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

function card(over: Record<string, unknown> = {}) {
  return { status: "ACTIVE", freeze: false, ...over } as never;
}

describe("fact 1 — the two status layers agree on every rung of the ladder", () => {
  const LADDER = ["PENDING", "APPROVED", "ACTIVE", "FAILED", "FREEZE", "TERMINATE"] as const;

  it.each(LADDER)("%s is recognised by at least one classifier", (status) => {
    const settled = normalizeProviderCardStatus(status);
    const issuance = classifyProviderIssuanceStatus(status);
    expect(settled !== null || issuance !== null, `${status} resolves to nothing`).toBe(true);
  });

  it("APPROVED maps to pending, not null — the defect this audit found", () => {
    expect(mapSwervCardStatus(card({ status: "APPROVED" }))).toBe("pending");
  });

  it("APPROVED is NOT active — the subtlest trap in the ladder", () => {
    expect(normalizeProviderCardStatus("APPROVED")).toBeNull();
    expect(mapSwervCardStatus(card({ status: "APPROVED" }))).not.toBe("active");
  });

  it("agrees with the issuance classifier on both pre-issuance rungs", () => {
    for (const status of ["PENDING", "APPROVED"]) {
      expect(classifyProviderIssuanceStatus(status)).toBe("provisioning");
      expect(mapSwervCardStatus(card({ status }))).toBe("pending");
    }
  });

  it("still refuses to guess at a status nobody recognises", () => {
    for (const status of ["", "  ", "banana", "PARTIALLY_ACTIVE"]) {
      expect(mapSwervCardStatus(card({ status }))).toBeNull();
    }
  });

  it("keeps termination and the freeze flag outranking everything", () => {
    expect(mapSwervCardStatus(card({ status: "TERMINATE", freeze: true }))).toBe("terminated");
    expect(mapSwervCardStatus(card({ status: "ACTIVE", freeze: true }))).toBe("frozen");
    expect(mapSwervCardStatus(card({ status: "APPROVED", freeze: true }))).toBe("frozen");
  });
});

describe("fact 2 — a charge reference must never be used to identify a transaction", () => {
  const webhook = code("webhooks/swervWebhook.ts");

  it("promotes a decline fee only on a field that NAMES its source transaction", () => {
    expect(webhook).toMatch(/source_transaction_id/);
    expect(webhook).toMatch(/origin_transaction_id/);
  });

  it("does not fall back to reference or id when correlating", () => {
    const at = webhook.indexOf("CARD_DECLINE_FEE");
    expect(at).toBeGreaterThan(-1);
    const branch = webhook.slice(at, at + 1200);
    expect(
      branch,
      "correlating a fee to a transaction by reference is what the provider says is unsafe",
    ).not.toMatch(/data\.transaction_id\s*\|\|\s*data\.reference/);
  });
});

describe("fact 3 — webhook authentication and the controls around it", () => {
  const routes = code("routes/routes.ts");
  const events = code("payment/adapters/swerv/webhookEvents.ts");

  it("verifies X-SWERV-SECRET in constant time, not with ===", () => {
    expect(events).toMatch(/x-swerv-secret/i);
    expect(events).toMatch(/constantTimeEquals\(/);
  });

  it("fails closed when the secret is not configured", () => {
    expect(events).toMatch(/NOT_CONFIGURED/);
  });

  it("applies the IP allowlist to the Swerv route — the gap this audit found", () => {
    expect(routes).toMatch(
      /app\.post\(\s*"\/api\/webhooks\/swerv"\s*,\s*webhookIpAllowlist/,
    );
  });

  it("leaves NO specifically-registered webhook route without the allowlist", () => {
    const registrations = [
      ...routes.matchAll(/app\.post\(\s*"(\/api\/webhooks\/[^"]+)"\s*,\s*([A-Za-z]+)/g),
    ];
    expect(registrations.length).toBeGreaterThan(0);
    for (const [, path, firstMiddleware] of registrations) {
      expect(
        firstMiddleware,
        `${path} is registered without webhookIpAllowlist as its first middleware`,
      ).toBe("webhookIpAllowlist");
    }
  });

  it("still applies it to the generic provider route", () => {
    expect(routes).toMatch(
      /app\.post\(\s*"\/api\/webhooks\/:provider"\s*,\s*webhookIpAllowlist/,
    );
  });
});

describe("fact 4 — Tier 2 is the ceiling, and no USD limit is derived from tier", () => {
  const kycSync = code("cards/kycSync.ts");
  const adapter = code("payment/adapters/SwervAdapter.ts");

  it("gates USD cards on tier 2, never tier 3", () => {
    expect(kycSync).toMatch(/FULL_KYC_TIER\s*=\s*2/);
    expect(kycSync).not.toMatch(/kycTier\s*<\s*3/);
  });

  it("sends the one tier value Swerv's enum accepts, and derives nothing from PulsePay's tier", () => {
    expect(adapter).toMatch(/SWERV_KYC_TIER\s*=\s*"FULL"/);
    expect(adapter).toMatch(/tier:\s*SWERV_KYC_TIER/);
    expect(adapter, "the rejected numeric mapping must not come back").not.toMatch(
      /tier:\s*profile\.tier\s*>=\s*2/,
    );
  });

  it("requires every address field Swerv requires, rather than sending them conditionally", () => {
    expect(adapter).toMatch(/missing\.push\("address\.postalCode"\)/);
    expect(adapter).toMatch(/missing\.push\("address\.state"\)/);
  });

  it("builds profile.address in exactly ONE place", () => {
    const assignments = kycSync.match(/profile\.address\s*=/g) ?? [];
    expect(assignments).toHaveLength(1);
    expect(kycSync).toMatch(/postalCode:\s*postalCode\s*\|\|\s*undefined/);
    expect(kycSync).not.toMatch(/SWERV_POSTAL_CODE/);
  });

  it("reports a missing postcode as the customer's to fix, not as pending at the issuer", () => {
    expect(kycSync).toMatch(/CARD_DETAILS_REQUIRED/);
    expect(kycSync).toMatch(/missingCardDetails/);
  });

  it("derives no USD card limit from a KYC tier", () => {
    for (const rel of ["cards/kycSync.ts", "limits.ts"]) {
      expect(code(rel), `${rel} should not derive a USD limit from a tier`).not.toMatch(
        /usdDailyLimit|usdLimitFor|USD_LIMIT_BY_TIER/,
      );
    }
  });
});

describe("the readiness report tells the truth about fabricated cards", () => {
  const production = { NODE_ENV: "production", ALLOW_MOCK_CARDS: "true" } as NodeJS.ProcessEnv;
  const staging = { NODE_ENV: "staging", ALLOW_MOCK_CARDS: "true" } as NodeJS.ProcessEnv;
  const off = { NODE_ENV: "staging" } as NodeJS.ProcessEnv;

  it("reports mocking as OFF in production even when the flag is set", () => {
    expect(mockCardsAllowedIn(production)).toBe(false);
  });

  it("reports separately that the flag was requested and refused", () => {
    expect(mockCardsRefusedIn(production)).toBe(true);
    expect(mockCardsRefusedIn(staging)).toBe(false);
  });

  it("reports mocking as ON where it genuinely is", () => {
    expect(mockCardsAllowedIn(staging)).toBe(true);
  });

  it("is off when the flag is absent", () => {
    expect(mockCardsAllowedIn(off)).toBe(false);
    expect(mockCardsRefusedIn(off)).toBe(false);
  });

  it("agrees with the gate the adapter actually uses", () => {
    const config = code("payment/config/PaymentConfig.ts");
    expect(config).toMatch(/ALLOW_MOCK_CARDS.*===\s*"true"\s*&&\s*!isProduction/s);
  });

  it("never reports the issuing mode as fabricated when it is not", () => {
    const readiness = code("readiness.ts");
    expect(readiness).not.toMatch(/cardIssuerMode:\s*env\.ALLOW_MOCK_CARDS/);
    expect(readiness).toMatch(/cardIssuerMode:\s*mockCardsAllowedIn\(env\)/);
  });
});

describe("fact 5 — a withdrawal is confirmed by webhook, not by the call returning", () => {
  const adapter = code("payment/adapters/SwervAdapter.ts");
  const withdrawal = code("cards/withdrawal.ts");

  it("declares the settlement model rather than leaving callers to assume", () => {
    expect(adapter).toContain('withdrawalSettlement = "CONFIRMED_BY_WEBHOOK"');
  });

  it("reads the transaction envelope instead of discarding the response", () => {
    expect(adapter).toContain("SwervTransactionEnvelope");
    expect(adapter).not.toMatch(/withdraw`[\s\S]{0,200}SwervSuccessResponse/);
  });

  it("keeps a missing id null rather than substituting a placeholder", () => {
    expect(withdrawal).not.toMatch(/providerTransactionId:\s*["'`]/);
  });

  it("does not credit the customer from the withdrawal call itself", () => {
    expect(adapter).not.toMatch(/\bdb\s*\./);
    expect(adapter).not.toMatch(/\bcardWithdrawals\b/);
    expect(adapter).not.toMatch(/\bwallets\b/);
  });
});

describe("fact 6 — no USD card claims an issuer-side PIN", () => {
  const adapter = code("payment/adapters/SwervAdapter.ts");
  const shim = code("card_provider_adapter.ts");

  it("declares NGN as the only PIN currency", () => {
    expect(adapter).toContain('cardPinCurrencies = ["NGN"]');
  });

  it("USD is absent from the PIN list, whatever else is contracted", () => {
    expect(adapter).not.toMatch(/cardPinCurrencies\s*=\s*\[[^\]]*"USD"/);
    expect(adapter).toContain('cardPinCurrencies = ["NGN"]');
  });

  it("records naira as contracted, so the PIN capability is reachable at all", () => {
    expect(adapter).toContain('CONTRACTED_CURRENCIES: readonly string[] = ["USD", "NGN"]');
  });

  it("the capability is read from the adapter, not hardcoded per call site", () => {
    expect(shim).toContain("provider.cardPinCurrencies");
  });

  it("does not treat the contactless activation code as a PIN", () => {
    const webhook = code("webhooks/swervWebhook.ts");
    expect(webhook).toMatch(/card\.contactless\.activation/);
    expect(webhook).not.toMatch(/contactless[\s\S]{0,400}?(cardPinHash|setCardPin)/);
  });
});

describe("the unit answer Swerv gave twice is contradicted by their own API", () => {
  it("the default is still minor, which is the unresolved part", async () => {
    const { swervAmountUnit } = await import("../../payment/adapters/swerv/amounts.js");
    const prior = process.env.SWERV_AMOUNT_UNIT;
    delete process.env.SWERV_AMOUNT_UNIT;
    try {
      expect(swervAmountUnit()).toBe("minor");
    } finally {
      if (prior === undefined) delete process.env.SWERV_AMOUNT_UNIT;
      else process.env.SWERV_AMOUNT_UNIT = prior;
    }
  });

  it("reads the balance of the measured card as 3 cents instead of $2.50", async () => {
    const { fromWireAmount } = await import("../../payment/adapters/swerv/amounts.js");
    const prior = process.env.SWERV_AMOUNT_UNIT;
    delete process.env.SWERV_AMOUNT_UNIT;
    try {
      expect(fromWireAmount(2.5, "USD")).toBe(0.03);
    } finally {
      if (prior === undefined) delete process.env.SWERV_AMOUNT_UNIT;
      else process.env.SWERV_AMOUNT_UNIT = prior;
    }
  });

  it("would instruct Swerv to move $1,000 when a customer funds $10", async () => {
    const { toWireAmount } = await import("../../payment/adapters/swerv/amounts.js");
    const prior = process.env.SWERV_AMOUNT_UNIT;
    delete process.env.SWERV_AMOUNT_UNIT;
    try {
      expect(toWireAmount(10, "USD")).toBe(1000);
    } finally {
      if (prior === undefined) delete process.env.SWERV_AMOUNT_UNIT;
      else process.env.SWERV_AMOUNT_UNIT = prior;
    }
  });

  it("is corrected by one environment variable, with no deploy and no code change", async () => {
    const { swervAmountUnit, toWireAmount, fromWireAmount } = await import(
      "../../payment/adapters/swerv/amounts.js"
    );
    const prior = process.env.SWERV_AMOUNT_UNIT;
    process.env.SWERV_AMOUNT_UNIT = "major";
    try {
      expect(swervAmountUnit()).toBe("major");
      expect(toWireAmount(10, "USD")).toBe(10);
      expect(fromWireAmount(2.5, "USD")).toBe(2.5);
    } finally {
      if (prior === undefined) delete process.env.SWERV_AMOUNT_UNIT;
      else process.env.SWERV_AMOUNT_UNIT = prior;
    }
  });
});
