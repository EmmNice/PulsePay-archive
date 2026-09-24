export function normaliseMerchantKey(input: string | null | undefined): string | null {
  const key = String(input ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
  return key.length > 0 ? key : null;
}

const CHANNEL_NOISE = new Set([
  "pos", "atm", "web", "ecom", "ecommerce", "online", "internet",
  "purchase", "payment", "payments", "transaction", "txn", "trans",
  "debit", "credit", "card", "visa", "mastercard", "mc", "maestro", "verve",
  "recurring", "subscription", "sub", "auth", "authorisation", "authorization",
  "intl", "international", "domestic",
]);

const TRAILING_REGION = new Set([
  "us", "usa", "ng", "nga", "gb", "uk", "eu", "ca", "au", "nz", "za", "ke",
  "gh", "ie", "nl", "de", "fr", "es", "it", "se", "no", "dk", "fi", "ch",
  "at", "be", "pt", "pl", "in", "sg", "hk", "jp", "cn", "ae", "sa", "eg",
]);

const TRAILING_CITY = new Set([
  "lagos", "abuja", "ibadan", "kano", "kaduna", "enugu", "benin", "jos",
  "ilorin", "abeokuta", "onitsha", "aba", "warri", "calabar", "uyo", "owerri",
  "portharcourt", "ph", "lekki", "ikeja", "yaba", "surulere", "vi", "ikoyi",
  "maitama", "wuse", "garki", "asokoro", "gwarinpa", "ajah", "festac",
]);

const AGGREGATOR_PREFIX = new Set([
  "sq", "square", "tst", "sp", "ic", "wpy", "eb", "paypal", "pp", "stripe",
  "paddle", "fs", "pwp", "chk", "shopify", "gumroad", "lemonsqueezy", "2co",
]);

export function isReferenceToken(token: string): boolean {
  if (/^\d{3,}$/.test(token)) return true;
  if (token.length < 4) return false;
  if (!/[a-z]/i.test(token) || !/\d/.test(token)) return false;
  const digits = (token.match(/\d/g) ?? []).length;
  return digits / token.length >= 0.25;
}

const DOMAIN_IN_DESCRIPTOR =
  /\b((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:com|net|org|io|co|ng|africa|shop|app|dev|ai|me|tv|store|online|site|xyz|info|biz|eu|uk|us|de|fr|nl|ca|au|za|ke|gh)(?:\.[a-z]{2})?)\b/i;

export interface ParsedDescriptor {
  label: string | null;
  key: string | null;
  domain: string | null;
  stripped: string[];
}

const EMPTY: ParsedDescriptor = { label: null, key: null, domain: null, stripped: [] };

function titleCaseToken(token: string): string {
  const hasVowel = /[aeiou]/i.test(token);
  const shortWithDigit = token.length <= 4 && /\d/.test(token);
  if (!hasVowel || shortWithDigit) return token.toUpperCase();
  return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
}

function stripTrailingNoise(tokens: string[], stripped: string[]): string[] {
  const out = [...tokens];
  while (out.length > 1) {
    const last = out[out.length - 1];
    const lowered = last.toLowerCase();
    const isNoise =
      TRAILING_REGION.has(lowered) ||
      TRAILING_CITY.has(lowered) ||
      CHANNEL_NOISE.has(lowered) ||
      isReferenceToken(last);
    if (!isNoise) break;
    stripped.push(out.pop() as string);
  }
  return out;
}

export function parseMerchantDescriptor(raw: string | null | undefined): ParsedDescriptor {
  const input = String(raw ?? "").trim();
  if (!input) return EMPTY;

  const stripped: string[] = [];

  const domainMatch = input.match(DOMAIN_IN_DESCRIPTOR);
  if (domainMatch) {
    const domain = domainMatch[1].toLowerCase().replace(/^www\./, "");
    const second = domain.split(".")[0];
    const label = titleCaseToken(second.replace(/-/g, " ")).trim();
    return {
      label: label || null,
      key: normaliseMerchantKey(second),
      domain,
      stripped,
    };
  }

  let working = input;
  const starSplit = input.split(/\s*\*\s*/);
  if (starSplit.length >= 2) {
    const head = normaliseMerchantKey(starSplit[0]) ?? "";
    if (AGGREGATOR_PREFIX.has(head)) {
      stripped.push(starSplit[0].trim());
      working = starSplit.slice(1).join(" ");
    } else {
      working = starSplit[0];
      stripped.push(...starSplit.slice(1).map((s) => s.trim()).filter(Boolean));
    }
  }

  let tokens = working
    .split(/[\s\-_/,.|#]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  while (tokens.length > 1 && CHANNEL_NOISE.has(tokens[0].toLowerCase())) {
    stripped.push(tokens.shift() as string);
  }

  tokens = stripTrailingNoise(tokens, stripped);

  const meaningful: string[] = [];
  for (const token of tokens) {
    const isNoise =
      CHANNEL_NOISE.has(token.toLowerCase()) || isReferenceToken(token) || /^\d+$/.test(token);
    if (isNoise) stripped.push(token);
    else meaningful.push(token);
  }

  if (meaningful.length === 0) return { ...EMPTY, stripped };

  const label = meaningful.map(titleCaseToken).join(" ").replace(/\s+/g, " ").trim();
  if (!label) return { ...EMPTY, stripped };

  return {
    label,
    key: normaliseMerchantKey(label),
    domain: null,
    stripped,
  };
}

function looksLikeMachineDescriptor(value: string): boolean {
  return !/[a-z]/.test(value);
}

export function descriptorFor(row: {
  merchantName?: string | null;
  description?: string | null;
}): string | null {
  const structured = String(row.merchantName ?? "").trim();
  if (structured) return structured;

  const legacy = String(row.description ?? "").trim();
  if (!legacy) return null;

  if (legacy.toLowerCase() === "card transaction") return null;

  const withoutCategory = legacy.replace(/\s*\([^)]*\)\s*$/, "").trim();
  if (!withoutCategory) return null;

  if (!looksLikeMachineDescriptor(withoutCategory)) return null;

  return withoutCategory;
}
