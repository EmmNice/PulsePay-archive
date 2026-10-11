import type { ProviderName } from "../types/IPaymentProvider.js";
import { paymentConfig } from "./PaymentConfig.js";

export type Capability =
  | "bank_credit"
  | "card_funding"
  | "bills"
  | "disbursement"
  | "card_issuing_ngn"
  | "card_issuing_usd";

const ENV_KEY: Record<Capability, string> = {
  bank_credit: "PROVIDER_BANK_CREDIT",
  card_funding: "PROVIDER_CARD_FUNDING",
  bills: "PROVIDER_BILLS",
  disbursement: "PROVIDER_DISBURSEMENT",
  card_issuing_ngn: "PROVIDER_CARD_ISSUING_NGN",
  card_issuing_usd: "PROVIDER_CARD_ISSUING_USD",
};

const DEFAULTS: Record<Capability, readonly ProviderName[]> = {
  bank_credit: ["psb"],
  card_funding: ["flutterwave"],
  bills: ["psb", "flutterwave"],
  disbursement: ["psb"],
  card_issuing_usd: ["swerv"],
  card_issuing_ngn: ["swerv"],
};

const KNOWN_PROVIDERS: readonly ProviderName[] = [
  "psb",
  "swerv",
  "flutterwave",
  "vtpass",
  "mock",
];

const BILLS_ONLY_PROVIDERS: readonly ProviderName[] = ["vtpass"];
const CARD_ISSUING_PROVIDERS: readonly ProviderName[] = ["swerv", "mock"];

export function isBillsOnlyProvider(name: ProviderName): boolean {
  return BILLS_ONLY_PROVIDERS.includes(name);
}

function isKnownProvider(value: string): value is ProviderName {
  return (KNOWN_PROVIDERS as readonly string[]).includes(value);
}

export const RETIRED_PROVIDERS: readonly ProviderName[] = [];

export function isRetiredProvider(name: ProviderName): boolean {
  return RETIRED_PROVIDERS.includes(name);
}

function legacyOverride(capability: Capability): ProviderName[] | null {
  switch (capability) {
    case "bills": {
      const raw = (process.env.BILL_PROVIDER ?? "").trim().toLowerCase();
      if (!raw || raw === "auto") return null;
      if (raw === "9psb" || raw === "psb") return ["psb"];
      if (raw === "vtpass") return ["vtpass"];
      if (raw === "flutterwave" || raw === "flw") return ["flutterwave"];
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
    case "bank_credit": {
      const raw = (process.env.INBOUND_CREDIT_PROVIDER ?? "").trim().toLowerCase();
      if (raw && isKnownProvider(raw)) return [raw];
      return null;
    }
    default:
      return null;
  }
}

function parseList(capability: Capability, raw: string): ProviderName[] {
  const out: ProviderName[] = [];
  for (const piece of raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    const name = piece === "9psb" ? "psb" : piece;
    if (!isKnownProvider(name)) {
      console.error(
        `[ProviderCapabilities] ${ENV_KEY[capability]} names unknown provider "${piece}" — ignoring it. ` +
          `Known providers: [${KNOWN_PROVIDERS.join(", ")}]. ` +
          `To add one: implement IPaymentProvider, add it to ProviderName, register it in PaymentProviderFactory.`,
      );
      continue;
    }
    if (capability !== "bills" && isBillsOnlyProvider(name)) {
      console.error(
        `[ProviderCapabilities] ${ENV_KEY[capability]} names "${piece}", which only serves bills — ignoring it. ` +
          `It has no IPaymentProvider adapter, so it cannot serve ${capability}.`,
      );
      continue;
    }
    if (!out.includes(name)) {
      const isCardIssuing =
        capability === "card_issuing_ngn" || capability === "card_issuing_usd";
      if (isCardIssuing && !CARD_ISSUING_PROVIDERS.includes(name)) {
        console.error(
          `[ProviderCapabilities] ${ENV_KEY[capability]} names "${piece}", but that provider ` +
            `cannot issue cards. Ignoring it; supported card issuers: ` +
            `[${CARD_ISSUING_PROVIDERS.join(", ")}].`,
        );
        continue;
      }
      out.push(name);
    }
  }
  return out;
}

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

export function primaryProviderFor(capability: Capability): ProviderName {
  return providersFor(capability)[0]!;
}

export function fallbackProvidersFor(capability: Capability): ProviderName[] {
  return providersFor(capability).slice(1);
}

export function cardIssuingCapability(currency: string): Capability {
  return currency?.toUpperCase() === "USD" ? "card_issuing_usd" : "card_issuing_ngn";
}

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

export function providerConfigured(name: ProviderName): boolean {
  if (isRetiredProvider(name)) return false;

  switch (name) {
    case "psb":
      return paymentConfig.psb.enabled;
    case "flutterwave":
      return paymentConfig.flutterwave.enabled;
    case "swerv":
      return paymentConfig.swerv.enabled;
    case "vtpass":
      return paymentConfig.vtpass.enabled;
    case "mock":
      return true;
  }
}

export const CAPABILITY_ENV_KEYS = Object.freeze({ ...ENV_KEY });
export const CAPABILITY_DEFAULTS = Object.freeze({ ...DEFAULTS });
export const KNOWN_PROVIDER_NAMES = Object.freeze([...KNOWN_PROVIDERS]);
