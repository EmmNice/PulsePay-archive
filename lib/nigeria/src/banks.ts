/**
 * Bank identity for display — the short tag and the brand colour behind it.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHAT THIS IS FOR, AND WHAT IT IS NOT
 * ─────────────────────────────────────────────────────────────────────────────
 * The owner has asked three times for bank logos in the transfer flow. This is the data
 * behind them, and it is deliberately NOT a set of logo images.
 *
 * A bank's logo is its trademark. Reproducing thirty of them by hand would mean thirty
 * approximations, each subtly wrong, in a banking app where getting a bank's identity
 * subtly wrong is worse than not showing one — a customer who half-recognises the mark next
 * to an account number is being invited to stop reading the name. So what a tile carries is
 * the bank's SHORT NAME on its BRAND COLOUR: "GTB" on orange, "ZENITH" on red, "UBA" on red.
 * That is what makes a row scannable in a list of twelve beneficiaries, and it is honest
 * about being a stand-in.
 *
 * It is also the contract the rest of this codebase already uses for exactly this problem.
 * `pulsepay-web/src/pages/VirtualCards.tsx` records it as "the coloured tile with initials is
 * ALWAYS painted and the logo composites over it", and `pulsepay-mobile/lib/billerLogos.ts`
 * layers remote biller logos on top of a compiled-in tile for the same reason: a cold start,
 * an offline launch or a failed request renders what the app rendered before logos existed,
 * never an empty square. If real bank logo assets are licensed later, they composite over
 * these tiles and nothing here changes.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THE NAME IS THE AUTHORITATIVE KEY, AND THE CODE IS ONLY AN ACCELERATOR
 * ─────────────────────────────────────────────────────────────────────────────
 * This is the reverse of the usual rule in this repo — `discos.ts` keys on the provider id
 * precisely because a display name must never be load-bearing — and the reason it is
 * reversed here is worth stating.
 *
 * The bank list is not ours. It arrives at runtime from `GET /api/transfers/banks`, which
 * proxies 9PSB's `get_banks`, and it carries `{ code, name }` where `code` is the NIP code.
 * We do not control that list, cannot enumerate it at build time, and it gains entries
 * whenever a new fintech is licensed. A hardcoded table of NIP codes here would be a table of
 * unverifiable constants: nothing in this repo could tell us a code was wrong, and the first
 * symptom would be a bank quietly rendering the wrong brand's colour.
 *
 * Name matching, by contrast, is already proven here. `bankShortCode` in
 * `pulsepay-mobile/lib/transferLogic.ts` has matched normalised, punctuation-free bank names
 * against a regex table for a while, with tests, and it works — "GTBank Plc", "Guaranty Trust
 * Bank" and "gtbank" all land on the same entry. That logic moves here and gains the colour.
 *
 * So: `match` is authoritative, `codes` is an optional fast path listing only codes worth
 * asserting, and **a miss on both is a normal, supported outcome** — `bankBrand` derives a
 * tag and a neutral colour rather than returning nothing. The cost of an unrecognised bank is
 * a grey tile with a sensible label, which is what every bank looked like before this file.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * ABOUT THE COLOURS
 * ─────────────────────────────────────────────────────────────────────────────
 * `bg` is each bank's primary brand colour as commonly recognised, chosen for
 * recognisability and legible contrast against `fg`. These are NOT lifted from official brand
 * guidelines and should not be presented as a bank's exact corporate colour. `banks.test.ts`
 * enforces the part that actually matters and can be checked: every pair clears a WCAG AA
 * contrast ratio, so the tag is readable on every tile in both themes.
 */

/** A bank's display identity. */
export interface BankBrand {
  /** Stable internal id. Ours, not a provider's — safe to rename only with its usages. */
  id: string;
  /** The short tag drawn on the tile: "GTB", "ACCESS", "MONIEPOINT". */
  short: string;
  /** The full name, for a tooltip or an accessible label. */
  label: string;
  /** Tile background — the bank's primary brand colour, approximated. */
  bg: string;
  /** Tag colour on `bg`. Contrast against `bg` is asserted by the tests. */
  fg: string;
  /**
   * Matched against the name, lowercased with every non-alphanumeric removed.
   *
   * So write `guarantytrust`, never `Guaranty Trust`. Anchor with `^` where a bare prefix
   * would collide — `^union` must not also claim "Unity Bank".
   */
  match: RegExp;
  /**
   * Known NIP codes, as an accelerator only. Optional, and incomplete on purpose: a code
   * listed here is one worth asserting, not the identity of the row.
   */
  codes?: readonly string[];
}

/**
 * The banks and fintechs a Nigerian customer is most likely to send to.
 *
 * Order is irrelevant — every lookup is by key — but kept roughly by familiarity so a human
 * editing the table can find a row.
 *
 * A bank absent from this list is NOT broken. It renders a derived tag on the neutral tile.
 * Add a row when a bank is common enough that its colour helps somebody scan a list, not to
 * chase completeness against a provider list that changes without us.
 */
export const BANK_BRANDS: readonly BankBrand[] = [
  // ── Tier 1 commercial ──────────────────────────────────────────────────────
  { id: "gtb",        short: "GTB",       label: "Guaranty Trust Bank",   bg: "#DD5900", fg: "#FFFFFF", match: /guarantytrust|gtbank|^gtb/,          codes: ["058"] },
  { id: "zenith",     short: "ZENITH",    label: "Zenith Bank",           bg: "#B31217", fg: "#FFFFFF", match: /^zenith/,                            codes: ["057"] },
  { id: "access",     short: "ACCESS",    label: "Access Bank",           bg: "#00507F", fg: "#FFFFFF", match: /^access/,                            codes: ["044"] },
  { id: "uba",        short: "UBA",       label: "United Bank for Africa", bg: "#A6192E", fg: "#FFFFFF", match: /unitedbankforafrica|^uba/,          codes: ["033"] },
  { id: "firstbank",  short: "FIRSTBANK", label: "First Bank of Nigeria",  bg: "#00447C", fg: "#FFFFFF", match: /firstbankofnigeria|^firstbank/,     codes: ["011"] },
  { id: "fidelity",   short: "FIDELITY",  label: "Fidelity Bank",         bg: "#00553F", fg: "#FFFFFF", match: /^fidelity/,                          codes: ["070"] },
  { id: "union",      short: "UNION",     label: "Union Bank",            bg: "#00558C", fg: "#FFFFFF", match: /^union/,                             codes: ["032"] },
  { id: "sterling",   short: "STERLING",  label: "Sterling Bank",         bg: "#B02A30", fg: "#FFFFFF", match: /^sterling/,                          codes: ["232"] },
  { id: "wema",       short: "WEMA",      label: "Wema Bank",             bg: "#65235C", fg: "#FFFFFF", match: /^wema/,                              codes: ["035"] },
  { id: "polaris",    short: "POLARIS",   label: "Polaris Bank",          bg: "#5C2E7E", fg: "#FFFFFF", match: /^polaris/,                           codes: ["076"] },
  { id: "keystone",   short: "KEYSTONE",  label: "Keystone Bank",         bg: "#1B5E3B", fg: "#FFFFFF", match: /^keystone/,                          codes: ["082"] },
  { id: "fcmb",       short: "FCMB",      label: "First City Monument Bank", bg: "#6B2C6E", fg: "#FFFFFF", match: /firstcitymonument|^fcmb/,        codes: ["214"] },
  { id: "stanbic",    short: "STANBIC",   label: "Stanbic IBTC Bank",     bg: "#00246B", fg: "#FFFFFF", match: /^stanbicibtc|stanbic/,               codes: ["221"] },
  { id: "stanchart",  short: "STANCHART", label: "Standard Chartered",    bg: "#0473EA", fg: "#FFFFFF", match: /standardchartered/,                  codes: ["068"] },
  { id: "ecobank",    short: "ECOBANK",   label: "Ecobank Nigeria",       bg: "#00548F", fg: "#FFFFFF", match: /^ecobank/,                           codes: ["050"] },
  { id: "unity",      short: "UNITY",     label: "Unity Bank",            bg: "#0F7A3D", fg: "#FFFFFF", match: /^unity/,                             codes: ["215"] },
  { id: "heritage",   short: "HERITAGE",  label: "Heritage Bank",         bg: "#0E6B4F", fg: "#FFFFFF", match: /^heritage/ },
  { id: "citi",       short: "CITIBANK",  label: "Citibank Nigeria",      bg: "#003B70", fg: "#FFFFFF", match: /^citi/ },

  // ── Digital banks and PSBs ─────────────────────────────────────────────────
  { id: "kuda",       short: "KUDA",      label: "Kuda Microfinance Bank", bg: "#40196D", fg: "#FFFFFF", match: /^kuda/ },
  { id: "opay",       short: "OPAY",      label: "OPay",                  bg: "#0F7A3D", fg: "#FFFFFF", match: /^opay|paycom/ },
  { id: "palmpay",    short: "PALMPAY",   label: "PalmPay",               bg: "#5B2D8E", fg: "#FFFFFF", match: /^palmpay/ },
  { id: "moniepoint", short: "MONIEPOINT", label: "Moniepoint",           bg: "#0357EE", fg: "#FFFFFF", match: /^moniepoint/ },
  { id: "9psb",       short: "9PSB",      label: "9 Payment Service Bank", bg: "#00713C", fg: "#FFFFFF", match: /^9payment|^9psb/,                   codes: ["120001"] },
  { id: "providus",   short: "PROVIDUS",  label: "Providus Bank",         bg: "#22303E", fg: "#FFFFFF", match: /^providus/,                           codes: ["101"] },
  { id: "vfd",        short: "VFD",       label: "VFD Microfinance Bank", bg: "#0B4F8A", fg: "#FFFFFF", match: /^vfd/ },
  { id: "sparkle",    short: "SPARKLE",   label: "Sparkle Microfinance Bank", bg: "#0A6B5C", fg: "#FFFFFF", match: /^sparkle/ },
  { id: "rubies",     short: "RUBIES",    label: "Rubies Microfinance Bank", bg: "#7A1338", fg: "#FFFFFF", match: /^rubies/ },
  { id: "mintyn",     short: "MINTYN",    label: "Mintyn Bank",           bg: "#134E8A", fg: "#FFFFFF", match: /^mintyn/ },      

  // ── Non-interest and newer commercial ──────────────────────────────────────
  { id: "jaiz",       short: "JAIZ",      label: "Jaiz Bank",             bg: "#00614A", fg: "#FFFFFF", match: /^jaiz/,                              codes: ["301"] },
  { id: "taj",        short: "TAJ",       label: "TAJBank",               bg: "#0E5C46", fg: "#FFFFFF", match: /^taj/ },
  { id: "lotus",      short: "LOTUS",     label: "Lotus Bank",            bg: "#6B4C1E", fg: "#FFFFFF", match: /^lotus/ },
  { id: "globus",     short: "GLOBUS",    label: "Globus Bank",           bg: "#5A2D82", fg: "#FFFFFF", match: /^globus/ },
  { id: "titan",      short: "TITAN",     label: "Titan Trust Bank",      bg: "#0B3C7A", fg: "#FFFFFF", match: /^titan/ },
  { id: "parallex",   short: "PARALLEX",  label: "Parallex Bank",         bg: "#1A4C7C", fg: "#FFFFFF", match: /^parallex/ },
  { id: "premiumtrust", short: "PREMIUM", label: "PremiumTrust Bank",     bg: "#0D5C7A", fg: "#FFFFFF", match: /^premiumtrust/ },
  { id: "signature",  short: "SIGNATURE", label: "Signature Bank",        bg: "#213A57", fg: "#FFFFFF", match: /^signature/ },
  { id: "optimus",    short: "OPTIMUS",   label: "Optimus Bank",          bg: "#1F3D6B", fg: "#FFFFFF", match: /^optimus/ },
  { id: "suntrust",   short: "SUNTRUST",  label: "SunTrust Bank",         bg: "#8A5A0B", fg: "#FFFFFF", match: /^suntrust/ },
] as const;

/**
 * PulsePay itself, for an internal transfer.
 *
 * Not in `BANK_BRANDS`: it is not a destination anybody picks from the bank list, and putting
 * it there would let a name match on a beneficiary called "PulsePay" pull a row out of a table
 * that is supposed to describe external banks. Exposed separately so an internal transfer can
 * still render a tile instead of a hole. `--primary` is coral; see `brand-tokens.test.ts`.
 */
export const PULSEPAY_BANK_BRAND: BankBrand = {
  id: "pulsepay",
  short: "PULSEPAY",
  label: "PulsePay Wallet",
  bg: "#B4452F",
  fg: "#FFFFFF",
  match: /^pulsepay|^internal/,
};

/** Neutral tile for a bank we have no row for. Grey, so it never implies a brand. */
export const UNKNOWN_BANK_COLOURS = { bg: "#4B5563", fg: "#FFFFFF" } as const;

/** Words carrying no identity — stripped before a tag is derived from a name. */
const BANK_NOISE =
  /\b(bank|plc|limited|ltd|nigeria|nig|microfinance|mfb|merchant|commercial|savings|and|of|for|the|company|co)\b/g;

/** The form `match` is tested against: lowercase, alphanumeric only. */
export function normaliseBankName(name: string | null | undefined): string {
  return (name ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Code → brand, built once. Only rows that declare a code appear. */
const BY_CODE: ReadonlyMap<string, BankBrand> = (() => {
  const m = new Map<string, BankBrand>();
  for (const brand of BANK_BRANDS) {
    for (const code of brand.codes ?? []) m.set(code, brand);
  }
  return m;
})();

/**
 * A short, recognisable tag for a bank — "GTB", "ACCESS", "MONIEPOINT".
 *
 * Moved here from `pulsepay-mobile/lib/transferLogic.ts` so web stops doing its own version of
 * it. Web's was a three-`replace` chain (`" Bank"`, `" MFB"`, `" Limited"`) inline in
 * `Transfer.tsx`, which left "Guaranty Trust" as "Guaranty Trust" where mobile said "GTB" — the
 * same bank labelled two different ways in two apps.
 *
 * Returns an empty string for empty input rather than a placeholder, so a caller can decide
 * whether to render a tag at all instead of drawing "—" under an avatar.
 */
export function bankShortLabel(name: string | null | undefined, maxLength = 9): string {
  const raw = (name ?? "").trim();
  if (!raw) return "";

  const normalised = normaliseBankName(raw);
  const known = BANK_BRANDS.find((b) => b.match.test(normalised));
  /*
   * Capped on this path too. Applying `maxLength` only to the derived branch made the
   * parameter silently conditional on whether a bank happened to be in the table, so
   * `bankShortLabel(name, 4)` returned "MONIEPOINT" for one bank and "SPAR" for another.
   */
  if (known) return known.short.slice(0, maxLength);

  /*
   * Derived. Strip the words shared by every institution and take what is left — usually one
   * distinguishing word. If stripping removes everything (a bank literally called "Commercial
   * Bank") fall back to the original first word, so a non-blank name never yields a blank tag.
   */
  const stripped = raw
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(BANK_NOISE, " ")
    .trim();
  const source = stripped || raw.toLowerCase().replace(/[^a-z0-9\s]/g, " ").trim();
  const first = source.split(/\s+/).filter(Boolean)[0] ?? "";
  return first.toUpperCase().slice(0, maxLength);
}

/** What a tile needs, for any bank — known or not. */
export interface BankTile {
  short: string;
  label: string;
  bg: string;
  fg: string;
  /** False when this is the derived neutral tile, so a caller can tell them apart. */
  known: boolean;
}

/**
 * The tile for a bank, from whatever the call site happens to have.
 *
 * Both arguments are optional because the display sites genuinely differ: a bank picker row has
 * a code and a name, a receipt has only a name, and a beneficiary has both. Resolution order is
 * code, then name, then derived — and it ALWAYS returns a tile. There is no null case, because
 * every caller would have had to invent the same fallback.
 *
 * `maxLength` is passed through to the derived tag; a narrow tile can ask for a shorter one.
 */
export function bankTile(
  input: { code?: string | null; name?: string | null },
  maxLength = 9,
): BankTile {
  const code = (input.code ?? "").trim();
  const name = (input.name ?? "").trim();

  const internal = PULSEPAY_BANK_BRAND.match.test(normaliseBankName(name)) || code === "internal";
  if (internal) {
    return {
      short: PULSEPAY_BANK_BRAND.short.slice(0, maxLength),
      label: name || PULSEPAY_BANK_BRAND.label,
      bg: PULSEPAY_BANK_BRAND.bg,
      fg: PULSEPAY_BANK_BRAND.fg,
      known: true,
    };
  }

  const byCode = code ? BY_CODE.get(code) : undefined;
  const byName = name ? BANK_BRANDS.find((b) => b.match.test(normaliseBankName(name))) : undefined;
  /*
   * Name wins a disagreement. The code index is a hand-maintained accelerator over a provider
   * list we cannot verify, so if the two disagree the one derived from the string the provider
   * sent for THIS bank is likelier to be right than our note about what a code means.
   */
  const brand = byName ?? byCode;

  if (brand) {
    return {
      short: brand.short.slice(0, maxLength),
      label: name || brand.label,
      bg: brand.bg,
      fg: brand.fg,
      known: true,
    };
  }

  return {
    short: bankShortLabel(name, maxLength),
    label: name,
    bg: UNKNOWN_BANK_COLOURS.bg,
    fg: UNKNOWN_BANK_COLOURS.fg,
    known: false,
  };
}

/** The brand for a NIP code, when we happen to have noted it. Mostly for tests. */
export function bankBrandByCode(code: string | null | undefined): BankBrand | undefined {
  return code ? BY_CODE.get(code.trim()) : undefined;
}

/** The brand whose `match` claims this name, if any. */
export function bankBrandByName(name: string | null | undefined): BankBrand | undefined {
  const normalised = normaliseBankName(name);
  if (!normalised) return undefined;
  return BANK_BRANDS.find((b) => b.match.test(normalised));
}

/**
 * Each bank's own website, which is what a logo service looks a brand up by. Only the domain
 * lives here; the logo image comes from the server's logo service and is drawn over the tile, so
 * a missing or wrong logo falls back to the tile above rather than an empty square.
 */
export const BANK_DOMAINS: Readonly<Record<string, string>> = {
  gtb: "gtbank.com",
  zenith: "zenithbank.com",
  access: "accessbankplc.com",
  uba: "ubagroup.com",
  firstbank: "firstbanknigeria.com",
  fidelity: "fidelitybank.ng",
  union: "unionbankng.com",
  sterling: "sterling.ng",
  wema: "wemabank.com",
  polaris: "polarisbanklimited.com",
  keystone: "keystonebankng.com",
  fcmb: "fcmb.com",
  stanbic: "stanbicibtcbank.com",
  stanchart: "sc.com",
  ecobank: "ecobank.com",
  unity: "unitybankng.com",
  heritage: "hbng.com",
  citi: "citi.com",
  kuda: "kuda.com",
  opay: "opayweb.com",
  palmpay: "palmpay.com",
  moniepoint: "moniepoint.com",
  "9psb": "9psb.com.ng",
  providus: "providusbank.com",
  vfd: "vbank.ng",
  sparkle: "sparkle.ng",
  rubies: "rubies.ng",
  mintyn: "mintyn.com",
  jaiz: "jaizbankplc.com",
  taj: "tajbank.com",
  lotus: "lotusbank.com",
  globus: "globusbank.com",
  titan: "titantrustbank.com",
  parallex: "parallexbank.com",
  premiumtrust: "premiumtrustbank.com",
  signature: "signaturebankng.com",
  optimus: "optimusbank.com",
  suntrust: "suntrustng.com",
};

/** The website of the bank named or coded, for its logo, or null when we do not know it. */
export function bankDomain(input: { code?: string | null; name?: string | null }): string | null {
  const name = (input.name ?? "").trim();
  const code = (input.code ?? "").trim();
  const brand = (name ? bankBrandByName(name) : undefined) ?? (code ? BY_CODE.get(code) : undefined);
  return brand ? BANK_DOMAINS[brand.id] ?? null : null;
}
