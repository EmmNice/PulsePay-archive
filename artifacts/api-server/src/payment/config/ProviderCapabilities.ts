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
 * This mattered more than it looked when the capability layer was introduced: that refactor
 * must not change which vendor serves any capability, so the defaults reproduced the routing
 * the hardcoded call sites had — 9PSB for banking, Flutterwave as the bills fallback, Allawee
 * for both card currencies.
 *
 * The card half of that is no longer true and the note is kept to explain why it changed.
 * Allawee has since been retired and Swerv is the USD issuer, so "reproduce the old routing"
 * would now mean defaulting to a provider this file itself refuses. See the card-issuing
 * entries below.
 */
const DEFAULTS: Record<Capability, readonly ProviderName[]> = {
  bank_credit: ["psb"],
  card_funding: ["flutterwave"],
  /*
   * 9PSB VAS primary, then VTpass, then Flutterwave.
   *
   * VTpass sits ahead of Flutterwave because it is the contracted fallback for airtime and
   * data, and because it reports its real commission on every vend — so a vend it serves can be
   * costed exactly, which a Flutterwave vend cannot.
   *
   * It used to serve airtime and data ONLY, answering `unconfigured` for electricity and cable.
   * That is no longer true — `SERVED_KINDS` in vtpass-bills.ts covers all four — and the stale
   * claim is corrected here rather than deleted because it was cited as the reason cable never
   * reached VTpass, which sent an investigation the wrong way.
   *
   * Order is the whole configuration. One entry means no fallback; `PROVIDER_BILLS` overrides
   * this list without a code change.
   */
  bills: ["psb", "vtpass", "flutterwave"],
  disbursement: ["psb"],
  /*
   * ── Card issuing: Swerv for USD, nothing for NGN ───────────────────────────
   *
   * Both of these defaulted to `["allawee"]`, which contradicted this same file: `allawee`
   * is in `RETIRED_PROVIDERS` below, and `providerConfigured` refuses a retired provider as
   * its FIRST statement, before it ever looks at credentials.
   *
   * So a deployment that set no `PROVIDER_CARD_ISSUING_*` variable resolved card issuing to
   * `"allawee"`, then found it unconfigured, and card issuing was unavailable out of the box
   * — while `logCapabilityRouting` printed a ⚠ line about a retired provider at every boot.
   * Swerv only worked if someone knew to set `PROVIDER_CARD_ISSUING_USD=swerv` explicitly,
   * which is exactly the kind of undocumented required-variable that makes a provider switch
   * feel like a code change.
   *
   * USD now defaults to the provider that actually issues USD cards. A deployment with Swerv
   * credentials works with no capability variables set at all.
   */
  card_issuing_usd: ["swerv"],
  /*
   * NGN card issuing, on Swerv's Verve product, contracted 2026-09-07.
   *
   * This line previously read `["allawee"]` — a deliberate fail-closed placeholder, because
   * Allawee had retired, no naira agreement existed, and `providerConfigured` returns false
   * for a retired provider. That was the honest way to say "naira cards are not available"
   * given the value must be a real `ProviderName` and the list may never be empty.
   *
   * Swerv is now the naira issuer, so the honest answer changed. Two other things had to move
   * with it and neither is optional: `CONTRACTED_CURRENCIES` in `SwervAdapter` (which refused
   * non-USD outright) and the ₦2,500 price in `cards/fees.ts`. Setting this alone would route
   * naira requests into an adapter that refuses them with a Swerv-branded error.
   *
   * `NGN_CARDS_VIA_9PSB=true` still redirects to 9PSB via `legacyOverride`, and 9PSB's card
   * methods still throw `UnsupportedOperationError` — that override remains a dead end and is
   * left in place only because removing it is a separate decision.
   */
  card_issuing_ngn: ["swerv"],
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
  "vtpass",
  "mock",
];

/**
 * Providers that serve ONLY bills, and therefore have no `IPaymentProvider` adapter.
 *
 * ## Why this list exists rather than a comment
 *
 * VTpass vends airtime and data. It has no accounts, no transfers, no cards and no KYC, so
 * there is nothing for it to implement on `IPaymentProvider` and `PaymentProviderFactory` will
 * throw "No adapter registered" if anything asks for it.
 *
 * Nothing does today — bills route through `BILL_PROVIDERS` in bills.ts, not the factory. But
 * `PROVIDER_DISBURSEMENT=vtpass` is a single typo away, and it would resolve cleanly here, pass
 * `providerConfigured` (the credentials are real), and then throw at the moment somebody tried
 * to send money. So the name is refused for any capability it cannot serve, using the same
 * loud-and-ignore path as an unknown name.
 */
const BILLS_ONLY_PROVIDERS: readonly ProviderName[] = ["vtpass"];

export function isBillsOnlyProvider(name: ProviderName): boolean {
  return BILLS_ONLY_PROVIDERS.includes(name);
}

function isKnownProvider(value: string): value is ProviderName {
  return (KNOWN_PROVIDERS as readonly string[]).includes(value);
}

/**
 * Providers PulsePay no longer does new business with.
 *
 * ## Why retirement is a state rather than a deletion
 *
 * Allawee is no longer a PulsePay provider. The obvious move — delete the adapter and drop
 * the name from `ProviderName` — would be wrong twice over:
 *
 *  1. **Customers still hold Allawee-issued cards.** Freeze, unfreeze, terminate and lookup
 *     on those cards must keep working, and they route by the card's OWN stored issuer
 *     (`virtual_cards.provider`), not by the currency default — that is exactly what
 *     `migrate_swerv.ts` backfilled the column for, and what
 *     `currency-provider-routing.test.ts` pins ("freezes a legacy Allawee card at Allawee
 *     even though USD now routes to Swerv"). Removing the adapter would strand real cards.
 *  2. **Historical financial records must stay queryable.** Transactions, card events and
 *     reconciliation rows name the provider; a name the code can no longer resolve turns
 *     the audit trail into orphaned strings.
 *
 * So the adapter stays and the NAME stays. What changes is that the provider can no longer
 * be chosen for anything NEW.
 *
 * ## How it is enforced
 *
 * `providerConfigured()` returns false for a retired provider regardless of whether its
 * credentials are still present. That is the single gate core code already asks before
 * calling a vendor — `cards/issuer.ts` uses
 * `providerConfigured(cardProviderNameFor(currency))` to decide whether issuing is available
 * at all — so retirement surfaces through the existing "this provider is not available"
 * path, cleanly and fail-closed, rather than as a late failure inside a payment call.
 *
 * ## What this deliberately does NOT do
 *
 * It does not silently repoint NGN card issuing at a different vendor. There is no
 * replacement: Swerv is the USD issuer, and every card method on `PsbAdapter` throws
 * `UnsupportedOperationError` because 9PSB publishes no card-issuance API. Choosing the next
 * NGN issuer is a commercial decision, and quietly routing customer card creation to a
 * vendor nobody verified would be worse than reporting the gap. The effect today is that NGN
 * card issuing reports itself unavailable, which is the honest state of the world.
 *
 * Retiring a provider is therefore: add it here. Bringing one back: remove it here.
 */
export const RETIRED_PROVIDERS: readonly ProviderName[] = ["allawee"] as const;

export function isRetiredProvider(name: ProviderName): boolean {
  return RETIRED_PROVIDERS.includes(name);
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
      // BILL_PROVIDER=9psb | psb | vtpass | flutterwave | flw | auto
      const raw = (process.env.BILL_PROVIDER ?? "").trim().toLowerCase();
      if (!raw || raw === "auto") return null;
      if (raw === "9psb" || raw === "psb") return ["psb"];
      /*
       * `vtpass` was MISSING, and its absence was silent.
       *
       * This predates VTpass being a bills provider at all, so the list was exhaustive when it was
       * written. Once VTpass was wired in, an operator setting `BILL_PROVIDER=vtpass` — the obvious
       * thing to write, and what was actually set in production — fell through to `return null`,
       * which means "no override". So the default chain stayed in force with 9PSB primary, and the
       * operator's explicit instruction was discarded without a word.
       *
       * That is the worst shape a configuration bug can take: the deployment looks configured, the
       * variable is right there in the dashboard, and the behaviour is the default.
       */
      if (raw === "vtpass") return ["vtpass"];
      if (raw === "flutterwave" || raw === "flw") return ["flutterwave"];
      /*
       * Loud, and still ignored — matching how `parseList` treats a name it does not know.
       *
       * Ignoring is right: a misunderstood provider name must not silently REDUCE the chain to
       * something the operator did not ask for, and the default chain is the safe reading of an
       * unusable value. Saying so is what was missing. `PROVIDER_BILLS` is named in the message
       * because it is the current interface and takes an ordered list, which is what somebody
       * reaching for this variable usually wants.
       */
      console.error(
        `[ProviderCapabilities] BILL_PROVIDER="${process.env.BILL_PROVIDER}" is not a value this ` +
          `variable understands, so it has been IGNORED and the default chain ` +
          `[${DEFAULTS.bills.join(", ")}] is in force. Accepted: 9psb, psb, vtpass, flutterwave, ` +
          `flw, auto. BILL_PROVIDER is legacy and pins ONE provider with no fallback — prefer ` +
          `PROVIDER_BILLS, which takes an ordered comma-separated list, e.g. ` +
          `PROVIDER_BILLS=vtpass,psb`,
      );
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
    /*
     * A bills-only provider named for anything else is refused here rather than at the moment
     * money is being moved. `PaymentProviderFactory` has no adapter for it, so accepting the
     * name would produce a chain that resolves, reports itself configured, and then throws
     * "No adapter registered" on the first real payment.
     */
    if (capability !== "bills" && isBillsOnlyProvider(name)) {
      console.error(
        `[ProviderCapabilities] ${ENV_KEY[capability]} names "${piece}", which only serves bills — ignoring it. ` +
          `It has no IPaymentProvider adapter, so it cannot serve ${capability}.`,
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

  /*
   * Say plainly when a capability still points at a RETIRED provider.
   *
   * `providerConfigured()` already makes this fail closed, so the risk is not a silent
   * mis-charge — it is a capability that is quietly unavailable and looks like a bug to
   * whoever fields the support ticket. Naming it at boot, with the variable to set, turns
   * "NGN cards stopped working" into a one-line diagnosis.
   */
  for (const c of caps) {
    const retired = providersFor(c).filter(isRetiredProvider);
    if (retired.length === 0) continue;
    console.error(
      `[ProviderCapabilities] ⚠ ${c} routes to RETIRED provider(s) [${retired.join(", ")}] — ` +
        `this capability is UNAVAILABLE for new work and will refuse rather than call them. ` +
        `Existing objects already held at that provider are unaffected (they route by their own ` +
        `stored provider). Point ${ENV_KEY[c]} at a live provider to restore it.`,
    );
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
  // A retired provider is never available for NEW work, whatever its credentials say.
  // See RETIRED_PROVIDERS — this is the single gate that enforces the retirement.
  if (isRetiredProvider(name)) return false;

  switch (name) {
    case "psb":
      return paymentConfig.psb.enabled;
    case "flutterwave":
      return paymentConfig.flutterwave.enabled;
    case "allawee":
      return paymentConfig.allawee.enabled;
    case "swerv":
      return paymentConfig.swerv.enabled;
    case "vtpass":
      return paymentConfig.vtpass.enabled;
    case "mock":
      // The test double needs no credentials.
      return true;
  }
}

/** Exported for tests and diagnostics — not for business logic. */
export const CAPABILITY_ENV_KEYS = Object.freeze({ ...ENV_KEY });
export const CAPABILITY_DEFAULTS = Object.freeze({ ...DEFAULTS });
export const KNOWN_PROVIDER_NAMES = Object.freeze([...KNOWN_PROVIDERS]);
