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
 * Which logo variant to ask for.
 *
 * Brandfetch serves a light and a dark treatment of the same mark, so a logo
 * designed for a white background does not disappear against the app's dark
 * theme. Both variants were confirmed to resolve and to honour the `.png` pin.
 *
 * `auto` is not a thing the CDN offers — the theme is baked into the URL. So a
 * client that supports both themes needs BOTH urls, which is why the row carries
 * two columns rather than one and the client picks per render. Resolving it
 * server-side from a single guess would mean every customer on the other theme
 * gets the wrong one.
 */
export type LogoTheme = "light" | "dark";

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
export function buildLogoUrl(
  domain: string | null | undefined,
  theme?: LogoTheme,
): string | null {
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
    // Omitted entirely when no theme is asked for, so the untinted default mark
    // is served rather than a light variant being forced on a dark screen.
    ...(theme ? [`theme/${theme}`] : []),
    `fallback/${LOGO_FALLBACK_MODE}`,
    "type/icon",
  ].join("/");

  /*
   * `.png` on the type segment. Verified against the live CDN:
   *
   *   .../type/icon.png → 200 image/png
   *   .../type/icon     → 200 image/webp
   *
   * The extension is the only thing that changes it — `format/png` as a path
   * segment is ignored and still returns WebP. This matters because expo-image
   * cannot render a remote SVG and WebP support is not worth relying on across
   * every Android webview the app runs in.
   */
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
  logoUrlDark?: string | null;
  logoCheckedAt: Date | null;
  logoOk: boolean | null;
}): boolean {
  if (!brandfetchEnabled) return false;
  if (!normaliseDomain(row.domain)) return false;

  // Never attempted, or attempted and produced nothing to show.
  if (!row.logoCheckedAt) return true;
  if (!row.logoUrl) return true;

  /*
   * A row missing ANY expected URL is stale, however recently it was touched.
   *
   * This is not hypothetical tidiness — it is the bug that shipped. `logo_url_dark`
   * was added as a new column, and every row already had a fresh `logo_url` from the
   * previous deploy, so the freshness check skipped all fifteen and the dark
   * variants were never composed. Production came back "with light logo: 15, with
   * dark logo: 0".
   *
   * Framing staleness as "is anything missing" rather than only "how old is it"
   * means the next column added to this row backfills itself on the next pass
   * instead of needing somebody to remember to force a refresh.
   */
  if (!row.logoUrlDark) return true;

  const age = Date.now() - new Date(row.logoCheckedAt).getTime();
  return row.logoOk ? age > RECHECK_OK_MS : age > RECHECK_MISS_MS;
}

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THERE IS NO SERVER-SIDE PROBE
 * ─────────────────────────────────────────────────────────────────────────────
 * There was one. It sent a HEAD to the composed URL and recorded whether the
 * logo resolved. It is gone, and the reason is worth keeping because the obvious
 * instinct is to add it back.
 *
 * Brandfetch blocks datacenter requests as automated traffic. Verified directly:
 * an identical request to the same URL returns
 *
 *   curl/8.0 user-agent      → 302, `x-bf-error: automated_traffic`
 *   okhttp/4.12.0 (i.e. RN)  → 200, image/png
 *
 * Node's `fetch` looks like the first one. So the probe did not measure whether a
 * brand had a logo — it measured that our server is a server, and it would have
 * written `logo_ok: false` across every row while the logos worked perfectly on
 * every real handset.
 *
 * Setting a browser user-agent from the server would make the check pass. It is
 * not done, for two reasons: it would be misrepresenting what we are in order to
 * get past a control that exists deliberately, and the traffic would still be the
 * automated traffic their terms prohibit.
 *
 * So resolution is COMPOSE-ONLY. `buildLogoUrl` is pure and deterministic — a
 * domain in, a URL out, no network. That is a strict improvement:
 *
 *   • zero server requests against the CDN, so nothing is spent from the monthly
 *     allowance on bookkeeping rather than on showing customers logos;
 *   • no timeout to wait on, so the refresh job is instant;
 *   • the honest signal is the CLIENT's `onError` — the only party that actually
 *     knows whether the image rendered on the device in front of a customer —
 *     and it already falls back to the drawn tile.
 *
 * `logo_ok` therefore no longer means "we checked". It means "a human vouched for
 * this URL" — set when an operator pastes one in — and is otherwise null.
 */

/**
 * Whether a URL is one we are willing to hand to a client.
 *
 * Used for operator-supplied URLs, where the value has been typed rather than
 * composed. https only: an http:// image is blocked by App Transport Security on
 * iOS and by cleartext policy on Android, so it would render as a blank tile that
 * looks like our bug rather than a bad row.
 */
export function isRenderableLogoUrl(url: string | null | undefined): boolean {
  const value = String(url ?? "").trim();
  if (!value.startsWith("https://")) return false;
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}
