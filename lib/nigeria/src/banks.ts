/**
 * Bank display identity: a short tag on the bank's brand colour, used instead of trademarked logos.
 *
 * Tiles are always painted; logos from the logo service composite over them when available.
 * The bank list comes from 9PSB `get_banks` via `GET /api/transfers/banks` and changes without us,
 * so the normalised name (`match`) is the authoritative key and NIP `codes` are only a fast path.
 * An unrecognised bank gets a derived tag on a neutral grey tile.
 * Colours approximate each brand and are not official; `banks.test.ts` checks WCAG AA contrast.
 */

/** A bank's display identity. */
export interface BankBrand {
  /** Stable internal id, not a provider's. */
  id: string;
  /** The short tag drawn on the tile, such as "GTB". */
  short: string;
  /** The full name, for a tooltip or an accessible label. */
  label: string;
  /** Tile background: the bank's primary brand colour, approximated. */
  bg: string;
  /** Tag colour on `bg`. Contrast against `bg` is asserted by the tests. */
  fg: string;
  /**
   * Matched against the name lowercased with non-alphanumerics removed, so write `guarantytrust`.
   * Anchor with `^` where a prefix would collide (`^union` must not match "Unity Bank").
   */
  match: RegExp;
  /**
   * Known NIP codes, as a fast path only. Optional and incomplete.
   */
  codes?: readonly string[];
}

/**
 * The banks and fintechs Nigerian customers most often send to. Order does not affect lookups.
 *
 * A bank missing here still renders a derived tag on the neutral tile.
 */
export const BANK_BRANDS: readonly BankBrand[] = [
  // Tier 1 commercial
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

  // Digital banks and PSBs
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

  // Non-interest and newer commercial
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
 * PulsePay itself, for internal transfers.
 *
 * Kept out of `BANK_BRANDS` so a beneficiary named "PulsePay" cannot match an external-bank row.
 * `--primary` is coral; see `brand-tokens.test.ts`.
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

/** Generic words stripped before deriving a tag from a name. */
const BANK_NOISE =
  /\b(bank|plc|limited|ltd|nigeria|nig|microfinance|mfb|merchant|commercial|savings|and|of|for|the|company|co)\b/g;

/** The form `match` is tested against: lowercase, alphanumeric only. */
export function normaliseBankName(name: string | null | undefined): string {
  return (name ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Code to brand index. Only rows that declare a code appear. */
const BY_CODE: ReadonlyMap<string, BankBrand> = (() => {
  const m = new Map<string, BankBrand>();
  for (const brand of BANK_BRANDS) {
    for (const code of brand.codes ?? []) m.set(code, brand);
  }
  return m;
})();

/**
 * A short tag for a bank, such as "GTB". Shared by web and mobile so both label banks the same way.
 *
 * Returns an empty string for empty input so the caller can choose not to render a tag.
 */
export function bankShortLabel(name: string | null | undefined, maxLength = 9): string {
  const raw = (name ?? "").trim();
  if (!raw) return "";

  const normalised = normaliseBankName(raw);
  const known = BANK_BRANDS.find((b) => b.match.test(normalised));
  /*
   * Apply `maxLength` to known banks too, not just derived tags.
   */
  if (known) return known.short.slice(0, maxLength);

  /*
   * Derive from the first distinctive word. If stripping removes everything, use the original first
   * word so a non-blank name never yields a blank tag.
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

/** What a tile needs, for any bank. */
export interface BankTile {
  short: string;
  label: string;
  bg: string;
  fg: string;
  /** False when this is the derived neutral tile, so a caller can tell them apart. */
  known: boolean;
}

/**
 * The tile for a bank from a code, a name or both. Resolves by name, then code, then a derived tag,
 * and always returns a tile.
 *
 * `maxLength` caps the tag for narrow tiles.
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
   * Name wins over code: the code index is hand-maintained over a provider list we cannot verify.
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
 * Each bank's website, which the server's logo service uses to look up its logo. A missing or wrong
 * logo falls back to the tile.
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
