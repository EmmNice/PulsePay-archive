import { bankBrandByName, normaliseBankName } from "@workspace/nigeria";
import { BANK_LOGO_INDEX } from "./bankLogoIndex.js";

const BASE = (process.env.APP_URL?.trim() || "https://pulsepay.com.ng").replace(/\/$/, "");
const BY_CODE = new Map(BANK_LOGO_INDEX.map(([code, , slug]) => [code, slug]));
const BY_NAME = new Map(BANK_LOGO_INDEX.map(([, name, slug]) => [name, slug]));

/** Names providers use that differ from the bank list's own. */
const ALIASES: Record<string, string> = {
  gtb: "guaranty-trust-bank",
  opay: "paycom",
  palmpay: "palmpay",
  moniepoint: "moniepoint-mfb-ng",
  kuda: "kuda-bank",
  "9psb": "9mobile-9payment-service-bank",
  firstbank: "first-bank-of-nigeria",
  uba: "united-bank-for-africa",
  access: "access-bank",
  zenith: "zenith-bank",
  fcmb: "first-city-monument-bank",
  gtbank: "guaranty-trust-bank",
  stanbic: "stanbic-ibtc-bank",
  wema: "wema-bank",
  sterling: "sterling-bank",
  fidelity: "fidelity-bank",
  polaris: "polaris-bank",
  ecobank: "ecobank-nigeria",
};

/** The name with the words every bank shares taken out, so "Kuda Microfinance Bank" meets "Kuda Bank". */
function core(name: string): string {
  return name
    .toLowerCase()
    .replace(/\(.*?\)/g, " ")
    .replace(/\b(microfinance|micro finance|mfb|mfbank|bank|plc|limited|ltd|nigeria|nig|company|services|digital|of)\b/g, " ")
    .replace(/[^a-z0-9]/g, "");
}
const BY_CORE = new Map<string, string>();
for (const [, , slug] of BANK_LOGO_INDEX) {
  const k = core(slug.replace(/-/g, " "));
  if (k && !BY_CORE.has(k)) BY_CORE.set(k, slug);
}

function slugFor(input: { code?: string | null; name?: string | null }): string | null {
  const name = input.name ?? "";
  const key = normaliseBankName(name).replace(/[^a-z0-9]/g, "");
  if (key) {
    if (BY_NAME.has(key)) return BY_NAME.get(key)!;
    // A known brand ("FCMB", "GTBank", "Opay") goes to its own logo before any loose match.
    const brand = bankBrandByName(name);
    if (brand && ALIASES[brand.id]) return ALIASES[brand.id];
    const c = core(name);
    if (c.length >= 3 && BY_CORE.has(c)) return BY_CORE.get(c)!;
    for (const [n, slug] of BY_NAME) {
      if (n.length >= 6 && (n.startsWith(key) || key.startsWith(n))) return slug;
    }
  }
  const code = (input.code ?? "").trim();
  return (code && BY_CODE.get(code)) || null;
}

/**
 * The bank's logo, served from our own site (/brand/banks/<slug>.png), so it shows on every
 * phone without depending on an outside logo service. Null when we have no logo for the bank;
 * the app then shows the bank's coloured tile.
 */
export function bankLogoUrl(input: { code?: string | null; name?: string | null }): string | null {
  const slug = slugFor(input);
  return slug ? `${BASE}/brand/banks/${slug}.png` : null;
}
