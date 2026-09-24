const BRAND_CASING: Record<string, string> = {
  dstv: "DStv",
  gotv: "GOtv",
  startimes: "StarTimes",
  showmax: "Showmax",
  netflix: "Netflix",
  mtn: "MTN",
  glo: "Glo",
  airtel: "Airtel",
  smile: "Smile",
  spectranet: "Spectranet",
  tv: "TV",
  hd: "HD",
  sd: "SD",
};

const IDENTIFIER_LABELS: Record<string, string> = {
  cable: "Smartcard",
  tv: "Smartcard",
  electricity: "Meter",
  airtime: "Phone",
  data: "Phone",
};

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)+$/;

const PRICEISH_SEGMENT = /^(?:n\d[\d.,]*|\d[\d.,]*)$/i;

const IDENTIFIER_CLAUSES = [
  /\s*[·|,-]?\s*\bfor\s+(?:iuc|smart\s?card|smartcard|meter|account|customer)\s*(?:number|no\.?|#)?\s*:?\s*[\d\s-]{4,}\s*$/i,
  /\s*[·|,-]?\s*\b(?:iuc|smart\s?card|smartcard|meter|account)\s*(?:number|no\.?|#)?\s*:\s*[\d\s-]{4,}\s*$/i,
  /\s*[·|,-]?\s*\bon\s+[\d][\d\s-]{5,}\s*$/i,
  /\s*\(\s*(?:iuc|smart\s?card|smartcard|meter|account)\s*:?\s*[\d\s-]{4,}\s*\)\s*$/i,
];

const text = (v: unknown): string => (typeof v === "string" ? v : v == null ? "" : String(v));

function tidy(s: string): string {
  return s
    .replace(/\(\s*\)/g, "")
    .replace(/\s{2,}/g, " ")
    .replace(/\s+([·,;:])/g, "$1")
    .replace(/^[\s·|,;:—-]+/, "")
    .replace(/[\s·|,;:—-]+$/, "")
    .trim();
}

function caseBrand(segment: string): string {
  const known = BRAND_CASING[segment.toLowerCase()];
  if (known) return known;
  if (/\d/.test(segment)) return segment.toUpperCase();
  return segment.charAt(0).toUpperCase() + segment.slice(1);
}

function humaniseSlug(slug: string): string {
  const segments = slug.split("-").filter(Boolean);
  let end = segments.length;
  while (end > 1 && PRICEISH_SEGMENT.test(segments[end - 1]!)) end -= 1;
  const kept = segments.slice(0, end);
  if (kept.length === 0) return "";
  return kept.map(caseBrand).join(" ");
}

function collapseRepeatedBrand(s: string): string {
  const tokens = s.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const next = tokens[i + 1];
    if (next && tokens[i]!.toLowerCase() === next.toLowerCase()) continue;
    out.push(tokens[i]!);
  }
  return out.join(" ");
}

export function sanitizeProductTitle(raw: unknown): string {
  const original = text(raw).trim();
  if (!original) return "";

  let s = original;

  for (const clause of IDENTIFIER_CLAUSES) s = s.replace(clause, "");

  s = s.replace(/\(\s*([a-z0-9]+(?:-[a-z0-9]+)+)\s*\)/g, (whole, slug: string) => {
    const human = humaniseSlug(slug);
    return human || whole;
  });

  s = s
    .split(/\s+/)
    .map((token) => {
      if (!SLUG.test(token)) return token;
      return humaniseSlug(token) || token;
    })
    .join(" ");

  s = collapseRepeatedBrand(s);

  const shouted = /^\(\s*([A-Z][A-Z_]*)\s*\)$/.exec(s.trim());
  if (shouted) {
    const word = shouted[1]!.replace(/_/g, " ").toLowerCase();
    s = word.charAt(0).toUpperCase() + word.slice(1);
  }

  s = tidy(s);

  return s || original;
}

export function groupIdentifierDigits(raw: unknown): string {
  const d = text(raw).replace(/\D/g, "");
  if (!d) return "";
  return d.replace(/(.{4})/g, "$1 ").trim();
}

export function formatCustomerIdentifier(kind: unknown, raw: unknown): string {
  const value = text(raw).trim();
  if (!value) return "";

  const label = IDENTIFIER_LABELS[text(kind).trim().toLowerCase()] ?? "";

  const shown = /^[\d\s.-]+$/.test(value) ? groupIdentifierDigits(value) || value : value;
  return label ? `${label} ${shown}` : shown;
}

export function productLine(kind: unknown, title: unknown, identifier: unknown): string {
  const left = sanitizeProductTitle(title);
  const right = formatCustomerIdentifier(kind, identifier);
  if (left && right) return `${left} · ${right}`;
  return left || right;
}
