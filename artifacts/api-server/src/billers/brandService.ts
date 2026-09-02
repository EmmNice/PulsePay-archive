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
  normaliseDomain,
  probeLogo,
  shouldResolveLogo,
} from "./brandLogo";

/** What a client receives. Deliberately narrower than the row. */
export interface PublicBillerBrand {
  id: string;
  kind: string;
  label: string;
  hint: string | null;
  logoUrl: string | null;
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
  return {
    id: row.billerId,
    kind: row.kind,
    label: row.label,
    hint: row.hint ?? null,
    logoUrl: row.logoUrl ?? null,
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
  checked: number;
  resolved: number;
  failed: number;
  skipped: number;
}

/**
 * Compose and store logo URLs for brands that need one.
 *
 * Never throws. This runs on a timer and from an admin button, and a brand-logo
 * refresh must not be able to take anything else down — every failure is counted
 * and moved past.
 *
 * `force` ignores the freshness windows, for the admin "refresh now" action after
 * someone has corrected a domain and wants to see the result immediately.
 */
export async function refreshBrandLogos(opts: { force?: boolean } = {}): Promise<RefreshOutcome> {
  const outcome: RefreshOutcome = { checked: 0, resolved: 0, failed: 0, skipped: 0 };

  if (!brandfetchEnabled) {
    /*
     * No client id, so every URL we could build would 403. Reported as skipped
     * rather than failed: an unconfigured deployment is a deliberate state — the
     * apps render their drawn tiles and nothing is broken.
     */
    const all = await db.select({ id: billerBrands.id }).from(billerBrands);
    outcome.skipped = all.length;
    return outcome;
  }

  const rows = await db.select().from(billerBrands).where(eq(billerBrands.isActive, true));

  for (const row of rows) {
    if (!opts.force && !shouldResolveLogo(row)) {
      outcome.skipped += 1;
      continue;
    }
    const domain = normaliseDomain(row.domain);
    if (!domain) {
      outcome.skipped += 1;
      continue;
    }

    const url = buildLogoUrl(domain);
    if (!url) {
      outcome.skipped += 1;
      continue;
    }

    outcome.checked += 1;
    const ok = await probeLogo(url);

    /*
     * The URL is stored even when the probe failed.
     *
     * With the default `lettermark` fallback the CDN returns a letter badge rather
     * than a 404, so a "failure" here is almost always a transport problem on OUR
     * side — a DNS blip, a timeout — not evidence that the brand has no logo.
     * Throwing the URL away on that basis would leave the tile blank for a month
     * because of a four-second network hiccup. `logo_ok` records the doubt; the
     * client still has something to try, and its own error handler falls back to
     * the drawn tile if the image genuinely does not load.
     */
    await db
      .update(billerBrands)
      .set({ logoUrl: url, logoOk: ok, logoCheckedAt: new Date(), updatedAt: new Date() })
      .where(eq(billerBrands.id, row.id));

    if (ok) outcome.resolved += 1;
    else outcome.failed += 1;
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
  patch: { domain?: string | null; logoUrl?: string | null; isActive?: boolean; label?: string },
  adminId: string,
): Promise<BillerBrand | undefined> {
  const set: Record<string, unknown> = { updatedBy: adminId, updatedAt: new Date() };

  if (patch.label !== undefined) set.label = patch.label;
  if (patch.isActive !== undefined) set.isActive = patch.isActive;

  if (patch.domain !== undefined) {
    const domain = normaliseDomain(patch.domain);
    set.domain = domain;
    set.logoUrl = null;
    set.logoOk = null;
    set.logoCheckedAt = null;
  }

  if (patch.logoUrl !== undefined) {
    const manual = String(patch.logoUrl ?? "").trim();
    set.logoUrl = manual || null;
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
