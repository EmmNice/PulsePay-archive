/**
 * Reading and refreshing the biller brand catalogue.
 *
 * ## The caching rule, which is the point of this module
 *
 * A logo URL is only ever composed when the database does not already hold one.
 * `listBrands()` reads the table and returns; it never contacts Brandfetch.
 * Resolution happens in `refreshBrandLogos()`, which is called on a schedule and
 * by an admin, and which skips any brand whose stored URL is still fresh.
 *
 * So the request path costs one indexed SELECT no matter how many customers open
 * the airtime screen, and the external CDN is touched roughly fifteen times a
 * month rather than once per render.
 *
 * ## Why the URL is stored at all, when it is deterministic
 *
 * It could be recomputed from the domain on every read. It is persisted because:
 *
 *   - it lets an operator paste a URL for a brand Brandfetch does not have,
 *     which is the whole escape hatch for the long tail;
 *   - it means clients never learn which provider we use, so replacing
 *     Brandfetch is a server change plus a backfill rather than an app release;
 *   - `logo_ok` alongside it records which domains actually resolved, so the
 *     seeded guesses can be reviewed instead of assumed.
 */
import { db } from "../db";
import { billerBrands, type BillerBrand } from "@workspace/db";
import { eq, asc } from "drizzle-orm";
import {
  brandfetchEnabled,
  buildLogoUrl,
  isRenderableLogoUrl,
  normaliseDomain,
  shouldResolveLogo,
} from "./brandLogo";

/** What a client receives. Deliberately narrower than the row. */
export interface PublicBillerBrand {
  id: string;
  kind: string;
  label: string;
  hint: string | null;
  logoUrl: string | null;
  /** The dark-theme mark. The client picks by active theme, not the server. */
  logoUrlDark: string | null;
  mark: string | null;
  bg: string | null;
  fg: string | null;
}

/**
 * The catalogue, as the apps consume it.
 *
 * `domain`, `logoOk` and `logoCheckedAt` are NOT included. A client has no use
 * for them, and the domain in particular is operational configuration — shipping
 * it would let a client compose its own logo URLs, which is the coupling this
 * design exists to avoid.
 */
export function toPublicBrand(row: BillerBrand): PublicBillerBrand {
  /*
   * Hybrid resolution, in one place: an operator-hosted `custom_logo_url` wins
   * over the composed Brandfetch URL. This is what gives 100% coverage — the
   * billers Brandfetch cannot serve (Glo, T2, several DISCOs) carry a custom
   * asset, everything else falls through to Brandfetch. Dark theme prefers a
   * custom dark asset, then the single custom asset, then the composed dark URL.
   */
  const light = row.customLogoUrl ?? row.logoUrl ?? null;
  const dark = row.customLogoUrlDark ?? row.customLogoUrl ?? row.logoUrlDark ?? null;
  return {
    id: row.billerId,
    kind: row.kind,
    label: row.label,
    hint: row.hint ?? null,
    logoUrl: light,
    logoUrlDark: dark,
    mark: row.mark ?? null,
    bg: row.bgColor ?? null,
    fg: row.fgColor ?? null,
  };
}

/**
 * Every active brand, cheapest possible read.
 *
 * Ordered by kind then sort_order so the clients do not each invent an ordering —
 * the sequence tiles appear in on the airtime screen is a product decision, and
 * it belongs next to the data.
 */
export async function listBrands(): Promise<PublicBillerBrand[]> {
  const rows = await db
    .select()
    .from(billerBrands)
    .where(eq(billerBrands.isActive, true))
    .orderBy(asc(billerBrands.kind), asc(billerBrands.sortOrder));
  return rows.map(toPublicBrand);
}

export interface RefreshOutcome {
  /** Rows whose URLs were (re)composed. */
  composed: number;
  /** Rows left alone — already fresh, no domain, or provider unconfigured. */
  skipped: number;
}

/**
 * Compose and store logo URLs for brands that need them.
 *
 * ## No network calls. At all.
 *
 * This used to HEAD each composed URL to check it resolved. That is removed —
 * Brandfetch blocks datacenter requests as automated traffic, verified directly
 * against the live CDN, so the probe reported failure for every brand while the
 * logos worked on every real handset. Full reasoning in `brandLogo.ts`.
 *
 * What remains is pure string composition against the local table, so this is
 * effectively free, cannot time out, and spends nothing from the monthly CDN
 * allowance on bookkeeping. Whether an image actually renders is answered by the
 * client's `onError`, which is the only place that observation is real.
 *
 * Never throws: it runs on a timer and from an admin button, and a logo refresh
 * must not be able to take anything else down.
 *
 * `force` ignores the freshness windows, for the admin "refresh now" after
 * someone has corrected a domain.
 */
export async function refreshBrandLogos(opts: { force?: boolean } = {}): Promise<RefreshOutcome> {
  const outcome: RefreshOutcome = { composed: 0, skipped: 0 };

  const rows = await db.select().from(billerBrands).where(eq(billerBrands.isActive, true));

  if (!brandfetchEnabled) {
    /*
     * No client id, so every URL would be rejected. Reported as skipped rather
     * than failed: an unconfigured deployment is a deliberate state in which the
     * apps render their drawn tiles and nothing is broken.
     */
    outcome.skipped = rows.length;
    return outcome;
  }

  for (const row of rows) {
    /*
     * A custom (operator-hosted) logo is authoritative — never compose or
     * overwrite for a row that has one, even under `force`. The whole reason it
     * exists is that Brandfetch has nothing usable for this brand, so re-resolving
     * would only waste a CDN call to produce a URL the read path ignores anyway.
     */
    if (isRenderableLogoUrl(row.customLogoUrl)) {
      outcome.skipped += 1;
      continue;
    }
    if (!opts.force && !shouldResolveLogo(row)) {
      outcome.skipped += 1;
      continue;
    }
    /*
     * An operator-supplied URL is never overwritten.
     *
     * `logo_ok` true means a human pasted it, which is a stronger claim than
     * anything we can compose — usually because Brandfetch has no record of that
     * brand and somebody hosted the mark themselves.
     */
    if (row.logoOk === true && isRenderableLogoUrl(row.logoUrl)) {
      outcome.skipped += 1;
      continue;
    }

    const domain = normaliseDomain(row.domain);
    const light = domain ? buildLogoUrl(domain) : null;
    const dark = domain ? buildLogoUrl(domain, "dark") : null;
    if (!light) {
      outcome.skipped += 1;
      continue;
    }

    await db
      .update(billerBrands)
      .set({
        logoUrl: light,
        logoUrlDark: dark,
        // Deliberately left null: nothing here has verified anything, and writing
        // `true` would be claiming an observation we did not make.
        logoOk: null,
        logoCheckedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(billerBrands.id, row.id));

    outcome.composed += 1;
  }

  return outcome;
}

/**
 * Update one brand from the admin panel.
 *
 * Changing the domain clears the resolved URL and its timestamp, so the next
 * refresh re-resolves instead of serving the old brand's logo under the new
 * domain — which would look like the edit had silently not worked.
 *
 * A manually supplied `logoUrl` is marked `logoOk: true` and left alone by the
 * freshness check, because a human pasting a URL is a stronger signal than
 * anything the probe can tell us.
 */
export async function updateBrand(
  billerId: string,
  patch: {
    domain?: string | null;
    logoUrl?: string | null;
    customLogoUrl?: string | null;
    customLogoUrlDark?: string | null;
    isActive?: boolean;
    label?: string;
  },
  adminId: string,
): Promise<BillerBrand | undefined> {
  const set: Record<string, unknown> = { updatedBy: adminId, updatedAt: new Date() };

  if (patch.label !== undefined) set.label = patch.label;
  if (patch.isActive !== undefined) set.isActive = patch.isActive;

  /*
   * The operator-hosted logo. Same https-only rule as `logoUrl` — an http:// URL
   * is blocked by App Transport Security on iOS and cleartext policy on Android,
   * so it would look correct in the admin panel and render blank on every device.
   * Setting it takes over from Brandfetch for this brand; clearing it (empty →
   * null) hands the brand back to the composed URL on the next refresh.
   */
  for (const [key, col] of [
    ["customLogoUrl", "customLogoUrl"],
    ["customLogoUrlDark", "customLogoUrlDark"],
  ] as const) {
    const value = patch[key];
    if (value !== undefined) {
      const url = String(value ?? "").trim();
      if (url && !isRenderableLogoUrl(url)) {
        throw Object.assign(new Error("A logo URL must be an absolute https:// address."), {
          code: "LOGO_URL_NOT_HTTPS",
        });
      }
      set[col] = url || null;
    }
  }

  if (patch.domain !== undefined) {
    const domain = normaliseDomain(patch.domain);
    set.domain = domain;
    set.logoUrl = null;
    set.logoOk = null;
    set.logoCheckedAt = null;
  }

  if (patch.logoUrl !== undefined) {
    const manual = String(patch.logoUrl ?? "").trim();
    if (manual && !isRenderableLogoUrl(manual)) {
      /*
       * Refused rather than stored. An http:// URL is blocked by App Transport
       * Security on iOS and by cleartext policy on Android, so accepting it would
       * produce a tile that is blank on every device while looking correct in the
       * admin panel — the worst possible split.
       */
      throw Object.assign(new Error("A logo URL must be an absolute https:// address."), {
        code: "LOGO_URL_NOT_HTTPS",
      });
    }
    set.logoUrl = manual || null;
    // `true` here means a human vouched for it, which the refresh job respects and
    // will not overwrite.
    set.logoOk = manual ? true : null;
    set.logoCheckedAt = manual ? new Date() : null;
  }

  const [row] = await db
    .update(billerBrands)
    .set(set)
    .where(eq(billerBrands.billerId, billerId))
    .returning();
  return row;
}
