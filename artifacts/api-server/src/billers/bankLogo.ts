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
};

function slugFor(input: { code?: string | null; name?: string | null }): string | null {
  const key = normaliseBankName(input.name ?? "").replace(/[^a-z0-9]/g, "");
  if (key) {
    if (BY_NAME.has(key)) return BY_NAME.get(key)!;
    // "Opay Digital Services Limited" against "OPay Digital Services Limited (OPay)": prefix either way.
    for (const [name, slug] of BY_NAME) {
      if (name.length >= 6 && (name.startsWith(key) || key.startsWith(name))) return slug;
    }
    const brand = bankBrandByName(input.name);
    if (brand && ALIASES[brand.id]) return ALIASES[brand.id];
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
