/**
 * Our Swerv integration, audited against what their technical team told us.
 *
 * ## Why this file is separate from `swervStatusVocabulary.test.ts`
 *
 * That file pins the six card statuses. This one pins the *other* answers the provider gave,
 * and the three defects the audit against them found — because a provider statement is a fact
 * about the outside world, and the only way it stays true in our code is if something asserts
 * it.
 *
 * The statements, quoted from their reply:
 *
 *   1. "Card statuses are PENDING, APPROVED, ACTIVE, FAILED, FREEZE, and TERMINATE."
 *   2. "card.charges.reference identifies the fee debit itself. It does not currently provide a
 *      reliable link to the originating card transaction."
 *   3. "Webhooks are authenticated using X-SWERV-SECRET over HTTPS. You may also apply rate
 *      limits and IP allowlisting as additional controls."
 *   4. "The highest effective KYC tier is Tier 2. We do not currently enforce separate USD card
 *      limits by KYC tier; limits are applied at card/provider level."
 *
 * (2) and (4) our code already agreed with — asserted here anyway, so a future change cannot
 * quietly reintroduce the correlation-by-reference bug or add a Tier 3 USD gate the provider
 * does not have.
 */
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

/** A minimal card object, so each case names only the field under test. */
function card(over: Record<string, unknown> = {}) {
  return { status: "ACTIVE", freeze: false, ...over } as never;
}

describe("fact 1 — the two status layers agree on every rung of the ladder", () => {
  /**
   * The provider's ladder, as they spell it.
   *
   * PENDING → APPROVED → (ACTIVE | FAILED) → (FREEZE | TERMINATE)
   */
  const LADDER = ["PENDING", "APPROVED", "ACTIVE", "FAILED", "FREEZE", "TERMINATE"] as const;

  it.each(LADDER)("%s is recognised by at least one classifier", (status) => {
    const settled = normalizeProviderCardStatus(status);
    const issuance = classifyProviderIssuanceStatus(status);
    expect(settled !== null || issuance !== null, `${status} resolves to nothing`).toBe(true);
  });

  it("APPROVED maps to pending, not null — the defect this audit found", () => {
    /*
     * THE fix. `mapSwervCardStatus` is what the adapter and the reconciler use for a card
     * OBJECT, and its `IN_PROGRESS` set omitted "approved" — so it fell through every branch
     * and returned `null` while `classifyProviderIssuanceStatus("APPROVED")` correctly said
     * "provisioning". Two layers, same provider string, different answers.
     *
     * `null` means "leave local state alone", so nothing broke loudly. But a card sitting at
     * APPROVED never reached the `pending` state the UI renders as "Activating…", so the
     * customer saw nothing while Swerv worked.
     */
    expect(mapSwervCardStatus(card({ status: "APPROVED" }))).toBe("pending");
  });

  it("APPROVED is NOT active — the subtlest trap in the ladder", () => {
    /*
     * Mapping it to active would hand the customer a card number that does not work yet. The
     * fix adds it to the in-progress set, never to the active one.
     */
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
    // The fix adds one word of vocabulary; it must not make the mapper credulous.
    for (const status of ["", "  ", "banana", "PARTIALLY_ACTIVE"]) {
      expect(mapSwervCardStatus(card({ status }))).toBeNull();
    }
  });

  it("keeps termination and the freeze flag outranking everything", () => {
    // Precedence is unchanged: terminated is final, then the freeze boolean.
    expect(mapSwervCardStatus(card({ status: "TERMINATE", freeze: true }))).toBe("terminated");
    expect(mapSwervCardStatus(card({ status: "ACTIVE", freeze: true }))).toBe("frozen");
    // And an in-progress status must not be able to override a freeze.
    expect(mapSwervCardStatus(card({ status: "APPROVED", freeze: true }))).toBe("frozen");
  });
});

describe("fact 2 — a charge reference must never be used to identify a transaction", () => {
  const webhook = code("webhooks/swervWebhook.ts");

  it("promotes a decline fee only on a field that NAMES its source transaction", () => {
    /*
     * The provider is explicit that `card.charges.reference` identifies the fee debit and not
     * the transaction that caused it. An earlier version matched
     * `transaction_id || reference || id` against recorded failures, which was wrong in the
     * dangerous direction: either it never matched — decoration — or it coincidentally matched
     * an unrelated failure and charged a customer PulsePay's failed-transaction fee for a
     * decline that was not theirs.
     */
    expect(webhook).toMatch(/source_transaction_id/);
    expect(webhook).toMatch(/origin_transaction_id/);
  });

  it("does not fall back to reference or id when correlating", () => {
    /*
     * The specific regression. `reference` and `id` are legitimate as an IDEMPOTENCY key — the
     * dedupe derivation in webhookEvents.ts uses them — but never as a correlation key, where
     * the wrong value is far worse than none.
     */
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
    // An unconfigured secret must reject every delivery, never accept them all.
    expect(events).toMatch(/NOT_CONFIGURED/);
  });

  it("applies the IP allowlist to the Swerv route — the gap this audit found", () => {
    /*
     * `webhookIpAllowlist` was wired to exactly one route: the generic
     * `/api/webhooks/:provider`. Swerv and Allawee are registered ABOVE that handler so it
     * cannot swallow their dispatch, and in gaining their own registration they silently lost
     * the control.
     *
     * Worse than simply being unprotected: `/api/diag/readiness` reported the allowlist as
     * "Enforced — only WEBHOOK_ALLOWED_IPS accepted" while these two routes accepted anything.
     * An operator who turned it on believed card webhooks were filtered and they were not.
     *
     * Swerv's team named IP allowlisting as a control to apply alongside the shared secret, so
     * this is their recommendation as well as ours.
     */
    expect(routes).toMatch(
      /app\.post\(\s*"\/api\/webhooks\/swerv"\s*,\s*webhookIpAllowlist/,
    );
  });

  it("applies it to the Allawee route too, which had the same gap", () => {
    expect(routes).toMatch(
      /app\.post\(\s*"\/api\/webhooks\/allawee"\s*,\s*webhookIpAllowlist/,
    );
  });

  it("still applies it to the generic provider route", () => {
    // The original wiring, which must not be lost while adding the two specific ones.
    expect(routes).toMatch(
      /app\.post\(\s*"\/api\/webhooks\/:provider"\s*,\s*webhookIpAllowlist/,
    );
  });
});

describe("fact 4 — Tier 2 is the ceiling, and no USD limit is derived from tier", () => {
  const kycSync = code("cards/kycSync.ts");
  const adapter = code("payment/adapters/SwervAdapter.ts");

  it("gates USD cards on tier 2, never tier 3", () => {
    /*
     * The provider's highest effective tier is 2. A Tier 3 gate would make USD cards
     * unobtainable for customers the provider considers fully verified.
     */
    expect(kycSync).toMatch(/FULL_KYC_TIER\s*=\s*2/);
    expect(kycSync).not.toMatch(/kycTier\s*<\s*3/);
  });

  it("submits PulsePay tier 3 as Swerv tier 2 rather than inventing a tier", () => {
    expect(adapter).toMatch(/tier:\s*profile\.tier\s*>=\s*2\s*\?\s*"2"\s*:\s*"1"/);
  });

  it("derives no USD card limit from a KYC tier", () => {
    /*
     * The provider applies limits at card/provider level. If we ever compute a USD ceiling from
     * a tier the two models diverge and a customer is refused by us for a limit the provider
     * does not have.
     */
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
    /*
     * The adapter's gate has always been `ALLOW_MOCK_CARDS === "true" && !isProduction`, but the
     * report read the raw env var — so a production deployment with a stray flag announced
     * fabricated card details while the cards were entirely real. An error in the alarming
     * direction, which is the safe one, and it still costs an operator an investigation into a
     * problem that does not exist.
     */
    expect(mockCardsAllowedIn(production)).toBe(false);
  });

  it("reports separately that the flag was requested and refused", () => {
    /*
     * The pair, exactly as ALLOW_TEST_MODE already gets: what is actually happening, and
     * whether the operator's flag is doing nothing. Nothing is fabricated, so this is not an
     * incident — but they believe something untrue about the deployment, and the flag is one
     * NODE_ENV change away from mattering.
     */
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
    /*
     * Two expressions of one rule, in two modules, and they must not drift — `computeReadiness`
     * is deliberately pure so it takes the env explicitly rather than reading `paymentConfig`.
     */
    const config = code("payment/config/PaymentConfig.ts");
    expect(config).toMatch(/ALLOW_MOCK_CARDS.*===\s*"true"\s*&&\s*!isProduction/s);
  });

  it("never reports the issuing mode as fabricated when it is not", () => {
    const readiness = code("readiness.ts");
    expect(readiness).not.toMatch(/allaweeMode:\s*env\.ALLOW_MOCK_CARDS/);
    expect(readiness).toMatch(/allaweeMode:\s*mockCardsAllowedIn\(env\)/);
  });
});
