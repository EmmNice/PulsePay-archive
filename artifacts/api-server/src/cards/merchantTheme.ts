/**
 * The drawn tile for a merchant with no logo.
 *
 * Most merchants will not resolve to a brand. The long tail of a Nigerian card
 * ledger is street-level: "Amaka Foods Lekki", a filling station, a pharmacy. None
 * of them are in any brand index, and that is not a failure — it is the normal
 * case, and it has to look deliberate rather than broken.
 *
 * So every merchant gets initials on a coloured tile, and a logo composites on top
 * only when one resolved. Same contract the biller tiles already use
 * (`components/ProviderMark.tsx`): the tile paints instantly from stored colours,
 * so there is never an empty square while an image loads and never a permanent
 * hole when one fails.
 *
 * WHY THE COLOUR IS DERIVED RATHER THAN RANDOM
 * ─────────────────────────────────────────────────────────────────────────────
 * A merchant's tile must be the same colour every time the customer sees it,
 * across devices and across re-resolutions, or the transaction list becomes a
 * flickering mess and the colour stops being a recognition cue. Hashing the key
 * gives stability for free, with no column to migrate and no risk of two rows
 * disagreeing.
 */

/**
 * Tile palettes, chosen to carry white text at accessible contrast.
 *
 * Deliberately excludes red and green. Those two carry meaning everywhere else in
 * this app — a failed transaction, a successful one — and a merchant tile that
 * happened to be red would read as an alarm about the payment.
 */
const PALETTE: ReadonlyArray<{ bg: string; fg: string }> = [
  { bg: "#2B4C7E", fg: "#FFFFFF" }, // indigo
  { bg: "#4A3F8F", fg: "#FFFFFF" }, // violet
  { bg: "#1F6F8B", fg: "#FFFFFF" }, // teal-blue
  { bg: "#7A4E2D", fg: "#FFFFFF" }, // umber
  { bg: "#5C5470", fg: "#FFFFFF" }, // slate-purple
  { bg: "#2F6E77", fg: "#FFFFFF" }, // deep cyan
  { bg: "#6B4C6A", fg: "#FFFFFF" }, // plum
  { bg: "#3E5C50", fg: "#FFFFFF" }, // pine (desaturated, not a "success" green)
  { bg: "#8A6A3B", fg: "#FFFFFF" }, // bronze
  { bg: "#44506B", fg: "#FFFFFF" }, // steel
];

/**
 * Stable index from a key.
 *
 * FNV-1a, 32-bit. Chosen because it is short, dependency-free and deterministic
 * across runtimes — the same merchant key must land on the same colour on the
 * server, in a test, and after a redeploy.
 */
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

/** The tile colours for a merchant key. Deterministic and total. */
export function paletteFor(key: string | null | undefined): MerchantTilePalette {
  const value = String(key ?? "").trim();
  // An empty key still needs a colour rather than an exception — an unparseable
  // descriptor is a normal row that must still render.
  if (!value) return PALETTE[0];
  return PALETTE[hashKey(value) % PALETTE.length];
}

/**
 * Up to two initials for the tile.
 *
 * Two, not four: a merchant list is dense and long strings inside a small circle
 * become unreadable. "Amaka Foods" → "AF"; "Netflix" → "NE"; "7Up" → "7U".
 *
 * Falls back to "?" rather than empty, so the tile is never a blank coloured
 * square that looks like a rendering bug.
 */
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
