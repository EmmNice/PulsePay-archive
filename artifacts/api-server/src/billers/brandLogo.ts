/**
 * Brand logos for billers, via Brandfetch's Logo Link CDN.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * FIVE THINGS THAT ARE EASY TO GET WRONG HERE
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * 1. **The CDN requires a client id.** `https://cdn.brandfetch.io/{domain}/...`
 *    on its own does not resolve — every request needs `?c=<CLIENT_ID>`.
 *
 * 2. **The client id is NOT a secret, and must not be treated as one.** It is
 *    carried in an image `src`, so it is visible to anyone who opens the app or
 *    the network tab. That is how Logo Link is designed to work. What IS secret
 *    is the Brandfetch *API key* (the Brand API, used for enrichment) — that
 *    never leaves the server and is not used by this module at all.
 *
 *    So "keep it out of the client bundle" cannot mean "keep it unseen". What it
 *    can mean, and what this module does, is keep the CONFIGURATION server-side:
 *    the URL is composed here and persisted to `biller_brands.logo_url`, and the
 *    clients render a URL they are handed. No client ships the id, the format,
 *    or the knowledge that Brandfetch is involved — so switching provider later
 *    is a server change and a backfill, not an app release.
 *
 * 3. **Never SVG for the mobile app.** Brandfetch serves WebP by default and SVG
 *    for some types. `expo-image` cannot render a remote SVG — this is already
 *    documented in `components/Avatar.tsx`, which works around the same problem.
 *    The format is pinned to PNG below for exactly that reason. A silently blank
 *    tile is the failure mode this avoids.
 *
 * 4. **Brandfetch requires a Referer header.** Their docs are explicit that a
 *    logo request must carry `Referer` with the request origin. A browser sends
 *    it; React Native's `Image` does not. The header the client must send is
 *    exported here as `LOGO_REFERER` so the mobile component and this module
 *    cannot disagree about it.
 *
 * 5. **`fallback/lettermark` means the CDN almost never 404s.** It renders a
 *    letter badge instead, so a client waiting for a 404 to show its own
 *    placeholder will wait forever. That is fine — but it means the local
 *    fallback covers TRANSPORT failure only, and it means we cannot use the HTTP
 *    status to learn whether a domain really has a logo. `LOGO_FALLBACK_MODE`
 *    exists so this is a decision rather than an accident; see the note on it.
 */

/**
 * Public. Ships inside every logo URL — see note 2. Configured rather than
 * hardcoded so a rotation does not need a code change.
 */
const CLIENT_ID = process.env.BRANDFETCH_CLIENT_ID?.trim() ?? "";

/**
 * Secret. NOT used to build logo URLs — it exists for the Brand API, and is
 * read here only so a deployment can be told it is misconfigured in one place.
 * Never log it, never return it, never put it in a URL.
 */
const API_KEY = process.env.BRANDFETCH_API_KEY?.trim() ?? "";

/** Logo Link is only usable with a client id. */
export const brandfetchEnabled = CLIENT_ID.length > 0;

/** Whether the secret half is present, for the diagnostics endpoint. */
export const brandApiConfigured = API_KEY.length > 0;

/**
 * What the CDN should do when a domain has no logo.
 *
 *   lettermark — Brandfetch draws a letter badge. Always 200, never blank.
 *   404        — the request fails, and OUR tile shows instead.
 *
 * Defaulting to `lettermark` because it is what was asked for and because a
 * guaranteed 200 is the safer thing to put on a payment screen. The cost is that
 * a Brandfetch-drawn badge will not match our typography, and that we cannot use
 * the status code to detect a missing brand. Set BRANDFETCH_FALLBACK=404 to get
 * our own drawn tile in those cases instead.
 */
const LOGO_FALLBACK_MODE = process.env.BRANDFETCH_FALLBACK?.trim() === "404" ? "404" : "lettermark";

/**
 * The Referer every logo request must carry. See note 4.
 *
 * Derived from APP_URL so it matches the origin actually registered with
 * Brandfetch rather than being a second thing to keep in sync.
 */
export const LOGO_REFERER = (process.env.APP_URL?.trim() || "https://pulsepay.com.ng").replace(/\/$/, "");

/** Square logos, retina-comfortable at the ~44px tiles the app draws. */
const LOGO_SIZE = 400;

/**
 * A domain, reduced to the form the CDN expects.
 *
 * Accepts what an operator would realistically type into an admin field — a
 * full URL, a `www.` prefix, trailing slashes, mixed case — because rejecting
 * "https://www.MTN.ng/" as invalid would be technically correct and useless.
 * Returns null when there is nothing resolvable, so callers get one thing to
 * check rather than an empty-string special case.
 */
export function normaliseDomain(input: string | null | undefined): string | null {
  let value = String(input ?? "").trim().toLowerCase();
  if (!value) return null;

  value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//, ""); // strip any scheme
  value = value.split("/")[0];                           // strip path
  value = value.split("?")[0].split("#")[0];
  value = value.replace(/^www\./, "");
  value = value.replace(/:\d+$/, "");                    // strip port

  // Must look like a hostname with at least one dot and no spaces.
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(value)) return null;
  return value;
}

/**
 * The logo URL for a domain, or null when we cannot build one.
 *
 * Pure and deterministic: same domain in, same URL out. That matters because the
 * result is persisted — a URL that varied per call would make the stored value
 * meaningless and defeat the point of caching it.
 *
 * Returns null rather than a broken URL when unconfigured, so a deployment
 * without a client id degrades to the drawn tiles instead of rendering hundreds
 * of failing image requests.
 */
export function buildLogoUrl(domain: string | null | undefined): string | null {
  if (!brandfetchEnabled) return null;
  const host = normaliseDomain(domain);
  if (!host) return null;

  /*
   * Path segments, in the order the docs use. `type/icon` asks for the square
   * mark rather than a wide wordmark — a wordmark squeezed into a 44px square
   * tile is unreadable, which is one of the objections the drawn-tile design
   * was built around.
   *
   * `.png` is pinned deliberately. See note 3: expo-image cannot render a remote
   * SVG, and WebP support is not worth relying on across every Android webview
   * the app runs in.
   */
  const path = [
    `domain/${encodeURIComponent(host)}`,
    `w/${LOGO_SIZE}`,
    `h/${LOGO_SIZE}`,
    `fallback/${LOGO_FALLBACK_MODE}`,
    "type/icon",
  ].join("/");

  return `https://cdn.brandfetch.io/${path}.png?c=${encodeURIComponent(CLIENT_ID)}`;
}

/**
 * Whether a stored logo should be resolved again.
 *
 * Two different waits on purpose. A brand that resolved is re-checked rarely —
 * the URL is deterministic, so the only reason to revisit is that the brand
 * changed its logo. A brand that FAILED is retried sooner but not immediately,
 * because the usual causes (a new domain not yet in Brandfetch's index, a
 * transient outage) do resolve on their own, and hammering a miss on every
 * render is the bandwidth waste this whole mechanism exists to avoid.
 */
const RECHECK_OK_MS = 30 * 24 * 60 * 60 * 1000;   // 30 days
const RECHECK_MISS_MS = 24 * 60 * 60 * 1000;      // 1 day

export function shouldResolveLogo(row: {
  domain: string | null;
  logoUrl: string | null;
  logoCheckedAt: Date | null;
  logoOk: boolean | null;
}): boolean {
  if (!brandfetchEnabled) return false;
  if (!normaliseDomain(row.domain)) return false;

  // Never attempted, or attempted and produced nothing to show.
  if (!row.logoCheckedAt) return true;
  if (!row.logoUrl) return true;

  const age = Date.now() - new Date(row.logoCheckedAt).getTime();
  return row.logoOk ? age > RECHECK_OK_MS : age > RECHECK_MISS_MS;
}

/**
 * Ask the CDN whether a domain actually has a logo.
 *
 * Only meaningful when `BRANDFETCH_FALLBACK=404`; with the default `lettermark`
 * every request is a 200 and this always reports success, which is why the
 * caller records the answer rather than treating it as authoritative.
 *
 * HEAD, not GET: we want the status, not 400KB of PNG. Short timeout, and any
 * failure is reported as "not ok" rather than thrown — a logo is decoration and
 * must never be able to fail a request that matters.
 */
export async function probeLogo(url: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const res = await fetch(url, {
      method: "HEAD",
      // Required by Brandfetch. See note 4.
      headers: { Referer: LOGO_REFERER },
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
