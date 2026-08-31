/**
 * Which provider serves which CAPABILITY — resolved from configuration.
 *
 * ## The problem this solves
 *
 * The adapter layer (`IPaymentProvider`, `PaymentProviderFactory`) was already
 * provider-agnostic, but the code that *chose* a provider was not. Selection was
 * scattered across the codebase as literal vendor names:
 *
 *   bills.ts:37   `RAW === "9psb" ? "9psb" : RAW === "flutterwave" ? ...`
 *   bills.ts:143  `if (MODE === "flutterwave") return flw.deliverBill(opts)`
 *   cards/provider-routing.ts  `process.env.NGN_CARDS_VIA_9PSB === "true" ? "psb" : "allawee"`
 *
 * So swapping a vendor meant editing business logic in several files. This module
 * makes the choice a single, declarative lookup: core code asks for "whoever
 * serves bills" and never learns who that is.
 *
 * ## The shape: an ORDERED list, not a single name
 *
 * Every capability resolves to an ordered list — `[primary, fallback, ...]`.
 * A one-element list simply means "no fallback". This is what lets the fallback
 * chain (see `../ProviderChain.ts`) be configured rather than coded, and it is
 * why `PROVIDER_BILLS=paystack,flutterwave` is a complete instruction to invert
 * today's ordering with no code change.
 *
 * ## Why the names are still validated against a closed union
 *
 * `ProviderName` remains a closed union by deliberate decision. A typo in an
 * environment variable must not silently resolve to a provider that does not
 * exist and surface at 2am inside a payment path, so unknown names are DROPPED
 * with a loud error and the built-in default is used instead. The alternative —
 * accepting any string — trades a build-time failure for a runtime one in the
 * worst possible place.
 *
 * ## Adding a provider
 *
 * 1. Implement `IPaymentProvider`.
 * 2. Add its name to `ProviderName` and register it in `PaymentProviderFactory`.
 * 3. Point one env var at it, e.g. `PROVIDER_BILLS=paystack,flutterwave`.
 *
 * No file in this directory, and no business logic anywhere, needs to change.
 */

import type { ProviderName } from "../types/IPaymentProvider.js";
import { paymentConfig } from "./PaymentConfig.js";

/**
 * A distinct thing a provider can do for PulsePay.
 *
 * Capabilities are deliberately finer-grained than providers: 9PSB serves
 * banking while Flutterwave serves card funding, and NGN and USD card issuing are
 * separate capabilities precisely so they can be pointed at different vendors —
 * which is the product requirement ("Naira card → Provider A, Dollar card →
 * Provider B").
 */
export type Capability =
  /** Owns inbound bank-transfer (NUBAN) credits. */
  | "bank_credit"
  /** ATM/debit-card funding of a PulsePay wallet. */
  | "card_funding"
  /** Bill payment / VAS vending. */
  | "bills"
  /** Outbound transfers to bank accounts. */
  | "disbursement"
  /** Issues and manages NGN virtual cards. */
  | "card_issuing_ngn"
  /** Issues and manages USD virtual cards. */
  | "card_issuing_usd";

/** The environment variable that configures each capability. */
const ENV_KEY: Record<Capability, string> = {
  bank_credit: "PROVIDER_BANK_CREDIT",
  card_funding: "PROVIDER_CARD_FUNDING",
  bills: "PROVIDER_BILLS",
  disbursement: "PROVIDER_DISBURSEMENT",
  card_issuing_ngn: "PROVIDER_CARD_ISSUING_NGN",
  card_issuing_usd: "PROVIDER_CARD_ISSUING_USD",
};

/**
 * Defaults that reproduce TODAY'S BEHAVIOUR exactly.
 *
 * This matters more than it looks: this refactor must not change which vendor
 * serves any capability. Anyone who deploys it without setting a single new
 * environment variable gets the same routing they had before — 9PSB for banking,
 * Flutterwave as the bills fallback, Allawee for both card currencies.
 */
const DEFAULTS: Record<Capability, readonly ProviderName[]> = {
  bank_credit: ["psb"],
  card_funding: ["flutterwave"],
  // 9PSB VAS primary, Flutterwave fallback — the arrangement bills.ts hard-coded.
  bills: ["psb", "flutterwave"],
  disbursement: ["psb"],
  // Allawee issues both currencies today. NGN moves to 9PSB (or anyone else) by
  // configuration once that issuer's card API is implemented.
  card_issuing_ngn: ["allawee"],
  card_issuing_usd: ["allawee"],
};

/**
 * Every name the factory can resolve.
 *
 * Kept as a runtime array because `ProviderName` is a compile-time type and this
 * module validates strings that arrive at runtime from the environment.
 */
const KNOWN_PROVIDERS: readonly ProviderName[] = [
  "psb",
  "allawee",
  "swerv",
  "flutterwave",
  "mock",
];

function isKnownProvider(value: string): value is ProviderName {
  return (KNOWN_PROVIDERS as readonly string[]).includes(value);
}

/**
 * Legacy environment variables, honoured so this refactor breaks no deployment.
 *
 * Each maps an older, provider-specific switch onto the capability it really
 * meant. They are read only when the new capability variable is absent, so a
 * deployment can migrate one capability at a time. New deployments should use the
 * `PROVIDER_*` variables; these are compatibility, not the interface.
 */
function legacyOverride(capability: Capability): ProviderName[] | null {
  switch (capability) {
    case "bills": {
      // BILL_PROVIDER=9psb | flutterwave | flw | auto
      const raw = (process.env.BILL_PROVIDER ?? "").trim().toLowerCase();
      if (!raw || raw === "auto") return null;
      if (raw === "9psb" || raw === "psb") return ["psb"];
      if (raw === "flutterwave" || raw === "flw") return ["flutterwave"];
      return null;
    }
    case "card_issuing_ngn": {
      /*
       * NGN_CARDS_VIA_9PSB routed NGN cards to 9PSB.
       *
       * Matched EXACTLY against "true" — not trimmed, not lowercased. That
       * strictness is deliberate and is pinned by
       * cards/__tests__/provider-routing.test.ts: a flag that redirects card
       * issuing to a provider whose card API is not implemented must not be
       * triggered by "TRUE", "1", "yes" or "on". A near-miss value means the
       * operator was unsure, and the safe reading of an unsure value is "no".
       */
      if (process.env.NGN_CARDS_VIA_9PSB === "true") return ["psb"];
      return null;
    }
    case "bank_credit": {
      // INBOUND_CREDIT_PROVIDER named the owner of NUBAN inflows.
      const raw = (process.env.INBOUND_CREDIT_PROVIDER ?? "").trim().toLowerCase();
      if (raw && isKnownProvider(raw)) return [raw];
      return null;
    }
    default:
      return null;
  }
}

/** Parse a comma-separated provider list, dropping unknown names loudly. */
function parseList(capability: Capability, raw: string): ProviderName[] {
  const out: ProviderName[] = [];
  for (const piece of raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    // Accept the legacy spelling of 9PSB so an operator can write either.
    const name = piece === "9psb" ? "psb" : piece;
    if (!isKnownProvider(name)) {
      console.error(
        `[ProviderCapabilities] ${ENV_KEY[capability]} names unknown provider "${piece}" — ignoring it. ` +
          `Known providers: [${KNOWN_PROVIDERS.join(", ")}]. ` +
          `To add one: implement IPaymentProvider, add it to ProviderName, register it in PaymentProviderFactory.`,
      );
      continue;
    }
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

/**
 * The ordered providers for a capability: `[primary, ...fallbacks]`.
 *
 * Never returns an empty list — an unusable configuration falls back to the
 * built-in default rather than leaving a payment path with nobody to call.
 */
export function providersFor(capability: Capability): ProviderName[] {
  const configured = (process.env[ENV_KEY[capability]] ?? "").trim();
  if (configured) {
    const parsed = parseList(capability, configured);
    if (parsed.length > 0) return parsed;
    console.error(
      `[ProviderCapabilities] ${ENV_KEY[capability]} was set but named no known provider — ` +
        `using the default [${DEFAULTS[capability].join(", ")}].`,
    );
  }

  const legacy = legacyOverride(capability);
  if (legacy && legacy.length > 0) return legacy;

  return [...DEFAULTS[capability]];
}

/** The primary provider for a capability — the first in the ordered list. */
export function primaryProviderFor(capability: Capability): ProviderName {
  return providersFor(capability)[0]!;
}

/** The configured fallbacks, in order, after the primary. */
export function fallbackProvidersFor(capability: Capability): ProviderName[] {
  return providersFor(capability).slice(1);
}

/** The capability that issues cards in a given currency. */
export function cardIssuingCapability(currency: string): Capability {
  return currency?.toUpperCase() === "USD" ? "card_issuing_usd" : "card_issuing_ngn";
}

/** Log the resolved routing once at startup, so a deployment can be audited. */
export function logCapabilityRouting(): void {
  const caps: Capability[] = [
    "bank_credit",
    "card_funding",
    "bills",
    "disbursement",
    "card_issuing_ngn",
    "card_issuing_usd",
  ];
  for (const c of caps) {
    const chain = providersFor(c);
    const shape = chain.length > 1 ? `${chain[0]} → ${chain.slice(1).join(" → ")}` : chain[0]!;
    console.log(`[ProviderCapabilities] ${c}: ${shape} (${ENV_KEY[c]})`);
  }
}

/**
 * Does this provider have the credentials it needs to be called at all?
 *
 * Core code must not ask "is Allawee configured?" — it asks "is whoever issues
 * USD cards configured?" via `providerConfigured(cardProviderNameFor("USD"))`.
 * That is what let the `allawee.allaweeEnabled` gates leave the routes layer.
 *
 * The switch is exhaustive over the closed `ProviderName` union, so adding a
 * provider without teaching this function about it is a COMPILE error rather than
 * a silent "not configured" that disables a payment path in production. That is
 * the main reason the union is worth keeping closed.
 */
export function providerConfigured(name: ProviderName): boolean {
  switch (name) {
    case "psb":
      return paymentConfig.psb.enabled;
    case "flutterwave":
      return paymentConfig.flutterwave.enabled;
    case "allawee":
      return paymentConfig.allawee.enabled;
    case "swerv":
      return paymentConfig.swerv.enabled;
    case "mock":
      // The test double needs no credentials.
      return true;
  }
}

/** Exported for tests and diagnostics — not for business logic. */
export const CAPABILITY_ENV_KEYS = Object.freeze({ ...ENV_KEY });
export const CAPABILITY_DEFAULTS = Object.freeze({ ...DEFAULTS });
export const KNOWN_PROVIDER_NAMES = Object.freeze([...KNOWN_PROVIDERS]);
