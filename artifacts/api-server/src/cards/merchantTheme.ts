const PALETTE: ReadonlyArray<{ bg: string; fg: string }> = [
  { bg: "#2B4C7E", fg: "#FFFFFF" },
  { bg: "#4A3F8F", fg: "#FFFFFF" },
  { bg: "#1F6F8B", fg: "#FFFFFF" },
  { bg: "#7A4E2D", fg: "#FFFFFF" },
  { bg: "#5C5470", fg: "#FFFFFF" },
  { bg: "#2F6E77", fg: "#FFFFFF" },
  { bg: "#6B4C6A", fg: "#FFFFFF" },
  { bg: "#3E5C50", fg: "#FFFFFF" },
  { bg: "#8A6A3B", fg: "#FFFFFF" },
  { bg: "#44506B", fg: "#FFFFFF" },
];

function hashKey(key: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

export interface MerchantTilePalette {
  bg: string;
  fg: string;
}

export function paletteFor(key: string | null | undefined): MerchantTilePalette {
  const value = String(key ?? "").trim();
  if (!value) return PALETTE[0];
  return PALETTE[hashKey(value) % PALETTE.length];
}

export function markFor(label: string | null | undefined): string {
  const words = String(label ?? "")
    .trim()
    .split(/\s+/)
    .filter((w) => /[a-z0-9]/i.test(w));

  if (words.length === 0) return "?";

  if (words.length === 1) {
    const single = words[0].replace(/[^a-z0-9]/gi, "");
    return (single.slice(0, 2) || "?").toUpperCase();
  }

  const initials = words
    .slice(0, 2)
    .map((w) => w.replace(/[^a-z0-9]/gi, "").charAt(0))
    .filter(Boolean)
    .join("");
  return (initials || "?").toUpperCase();
}
