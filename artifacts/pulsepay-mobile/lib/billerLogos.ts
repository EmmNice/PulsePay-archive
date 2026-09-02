/**
 * Remote biller brands, layered over the compiled-in catalogue.
 *
 * ## The merge rule, which is the whole design
 *
 * `lib/providerBrands.ts` stays the source of truth for everything needed to DRAW
 * a tile — the mark, the colours, the ordering. This module adds one thing on
 * top: a logo URL, when the server has one.
 *
 * That layering is deliberate rather than tidy. The header of `providerBrands.ts`
 * argued against remote logos because a payment screen rendering blank squares
 * while images load is worse than one rendering solid tiles, and that objection
 * is correct. Keeping the drawn tile as the base and treating the logo as an
 * enhancement means:
 *
 *   - a cold start, an offline launch, or a failed request renders exactly what
 *     the app rendered before logos existed — never an empty square;
 *   - the network request is not on the critical path of choosing who to pay;
 *   - a brand the server has never heard of still draws, because the local
 *     catalogue is consulted first and the remote list only ever adds to it.
 *
 * ## Why the client knows nothing about the logo provider
 *
 * The server sends a complete URL. There is no client-side URL composition, no
 * client id, no CDN hostname, no format string. Replacing the logo provider is a
 * server change and a backfill — not an app release that has to reach every
 * installed handset.
 */

/** Exactly the shape `GET /api/billers/brands` returns. */
export interface RemoteBillerBrand {
  id: string;
  kind: string;
  label: string;
  hint: string | null;
  logoUrl: string | null;
  /** The dark-theme treatment. Null when the server has not composed one. */
  logoUrlDark: string | null;
  mark: string | null;
  bg: string | null;
  fg: string | null;
}

/**
 * Brandfetch requires a Referer header on logo requests, and React Native's
 * `Image` does not send one.
 *
 * This is the specific reason a logo can work in a browser and silently fail in
 * the app. `expo-image` accepts request headers on a remote source, so it is set
 * explicitly. The value has to be an origin the logo provider recognises.
 */
export const LOGO_REQUEST_HEADERS: Record<string, string> = {
  Referer: 'https://pulsepay.com.ng',
};

/**
 * Index the remote list by a normalised id so lookups survive casing.
 *
 * The ids are provider-facing strings — `9mobile`, `Startimes`, `IKEJA` — and the
 * mixed casing is deliberate on the server side. Normalising only for the lookup
 * key means a case difference between the table and the compiled-in catalogue
 * costs a logo, not a crash.
 */
export function indexBrands(brands: RemoteBillerBrand[] | null | undefined): Map<string, RemoteBillerBrand> {
  const map = new Map<string, RemoteBillerBrand>();
  for (const b of brands ?? []) {
    const key = normaliseBillerId(b?.id);
    if (key) map.set(key, b);
  }
  return map;
}

/** Lowercase, letters and digits only — matches `brandFor`'s own leniency. */
export function normaliseBillerId(id: string | null | undefined): string {
  return String(id ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * The logo URL for a biller, or null.
 *
 * Returns null for anything that is not an absolute https URL. That check is not
 * paranoia about the shape of our own data — it is because this value goes
 * straight into an image source, and an `http://` URL would be blocked by ATS on
 * iOS and by cleartext policy on modern Android, producing a blank tile that
 * looks like a bug in this app rather than a misconfigured row.
 */
export function logoUrlFor(
  billerId: string,
  index: Map<string, RemoteBillerBrand>,
  /**
   * The app's active theme.
   *
   * The variant is baked into the URL — the CDN has no "auto" — so the choice has
   * to happen here, per render, rather than being resolved once on the server. A
   * server that picked one would hand every customer on the other theme a mark
   * that vanishes into their background.
   */
  theme: 'light' | 'dark' = 'light',
): string | null {
  const brand = index.get(normaliseBillerId(billerId));
  if (!brand) return null;

  /*
   * Dark preferred when the theme is dark, but the light URL is the fallback
   * rather than nothing.
   *
   * A brand with no dark variant composed is common — the server only fills it in
   * when it has a domain — and showing the light mark on a dark screen is a
   * cosmetic compromise. Showing no logo at all would be a worse one.
   */
  const preferred = theme === 'dark' ? brand.logoUrlDark : brand.logoUrl;
  const url = (preferred ?? brand.logoUrl ?? '').trim();
  if (!url) return null;

  /*
   * https only. Not paranoia about our own data: this value goes straight into an
   * image source, and an http:// URL is blocked by App Transport Security on iOS
   * and by cleartext policy on modern Android — producing a blank tile that looks
   * like a bug in this app rather than a misconfigured row.
   */
  if (!url.startsWith('https://')) return null;
  return url;
}

/**
 * The label the server prefers, falling back to whatever the app already shows.
 *
 * This exists so a rebrand — 9mobile becoming T2 — can be corrected without an
 * app release, which was one of the two reasons for moving the catalogue into the
 * database at all.
 */
export function labelFor(
  billerId: string,
  index: Map<string, RemoteBillerBrand>,
  fallback: string,
): string {
  const remote = index.get(normaliseBillerId(billerId))?.label?.trim();
  return remote || fallback;
}
