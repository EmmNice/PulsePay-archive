/**
 * The merchant brand catalogue: discovery, resolution, and reading.
 *
 * ## The caching rule
 *
 * The request path NEVER resolves anything. `merchantsForKeys()` is one indexed
 * SELECT and returns; it makes no external call, so opening a card's transaction
 * list costs the same whether the merchants are known or not.
 *
 * Resolution happens in `resolveOutstandingMerchants()`, on a schedule and from an
 * admin button. Because a merchant key is stable and shared across every customer
 * who shops there, "Netflix" is looked up ONCE for the whole platform and then
 * never again — not once per transaction, and not once per customer.
 *
 * ## Discovery, and why it is decoupled from resolution
 *
 * `recordMerchantSighting()` runs inside the webhook. It only ever writes local
 * rows: an upsert that either creates a row with its drawn tile or bumps a
 * counter. No network, no scoring, nothing that can be slow or fail in an
 * interesting way, because it sits on the path that records a customer's money
 * moving. Getting the logo is strictly a later, lower-stakes job.
 */
import { db } from "../db";
import { cardMerchants, type CardMerchant } from "@workspace/db";
import { eq, inArray, sql, asc, and, or, isNull, lt, desc } from "drizzle-orm";
import {
  brandfetchEnabled,
  buildLogoUrl,
  isRenderableLogoUrl,
  normaliseDomain,
} from "../billers/brandLogo";
import { parseMerchantDescriptor } from "./merchantDescriptor";
import { resolveMerchantDomain } from "./merchantResolver";
import { markFor, paletteFor } from "./merchantTheme";

/**
 * How long before an unresolved merchant is tried again.
 *
 * Long on purpose. A merchant that did not resolve usually did not resolve because
 * it is a corner shop that will never be in a brand index, and retrying thousands
 * of those daily would spend the whole allowance re-confirming the same misses.
 * Seven days is short enough to pick up a genuinely new brand and long enough to
 * stop the long tail dominating the job.
 */
const RETRY_UNRESOLVED_MS = 7 * 24 * 60 * 60 * 1000;

/** What a client is allowed to see. Narrower than the row, deliberately. */
export interface PublicCardMerchant {
  key: string;
  label: string;
  logoUrl: string | null;
  logoUrlDark: string | null;
  mark: string | null;
  bg: string | null;
  fg: string | null;
}

/**
 * The client projection.
 *
 * `domain`, `resolutionSource`, `resolutionScore` and `reviewNeeded` are withheld.
 * A client has no use for them and two are actively sensitive to leak: the domain
 * would let a client compose its own CDN URLs (the coupling this design exists to
 * avoid), and `reviewNeeded` is an internal admission of uncertainty that would be
 * meaningless and alarming in a customer's transaction list.
 */
export function toPublicMerchant(row: CardMerchant): PublicCardMerchant {
  return {
    key: row.merchantKey,
    label: row.label,
    logoUrl: row.logoUrl ?? null,
    logoUrlDark: row.logoUrlDark ?? null,
    mark: row.mark ?? null,
    bg: row.bgColor ?? null,
    fg: row.fgColor ?? null,
  };
}

/**
 * Record that a merchant was seen, creating its row if this is the first time.
 *
 * Local only — see the module note. Returns nothing useful on purpose: the caller
 * is a webhook recording a payment, and it must not branch on whether a brand
 * lookup succeeded.
 *
 * Never throws. A failure here means a missing logo, and a missing logo must never
 * be the reason a card transaction is not recorded.
 */
export async function recordMerchantSighting(input: {
  key: string;
  label: string;
  descriptor?: string | null;
  mcc?: string | null;
}): Promise<void> {
  const key = String(input.key ?? "").trim();
  const label = String(input.label ?? "").trim();
  if (!key || !label) return;

  const palette = paletteFor(key);

  try {
    await db
      .insert(cardMerchants)
      .values({
        merchantKey: key,
        label,
        sampleDescriptor: input.descriptor ?? null,
        mcc: input.mcc ?? null,
        mark: markFor(label),
        bgColor: palette.bg,
        fgColor: palette.fg,
        seenCount: 1,
        lastSeenAt: new Date(),
      })
      .onConflictDoUpdate({
        target: cardMerchants.merchantKey,
        /*
         * On a repeat sighting, bump the counter and the timestamp — and NOTHING
         * else.
         *
         * Specifically not the label: an operator may have corrected it, and the
         * parser that produced this sighting would overwrite that correction on the
         * customer's very next purchase there. The counter is what orders the
         * review queue, so the busiest unreviewed merchants surface first.
         */
        set: {
          seenCount: sql`${cardMerchants.seenCount} + 1`,
          lastSeenAt: new Date(),
          updatedAt: new Date(),
        },
      });
  } catch (error) {
    console.error(
      `[cardMerchants] could not record sighting for "${key}":`,
      error instanceof Error ? error.message : error,
    );
  }
}

/**
 * Brands for a page of transactions, in one query.
 *
 * Batched by key rather than looked up per row: a transaction list of 100 rows at
 * one merchant must not be 100 queries. Returns a Map so the caller joins in
 * memory without caring about ordering.
 */
export async function merchantsForKeys(
  keys: Array<string | null | undefined>,
): Promise<Map<string, PublicCardMerchant>> {
  const unique = Array.from(
    new Set(keys.map((k) => String(k ?? "").trim()).filter((k) => k.length > 0)),
  );
  const out = new Map<string, PublicCardMerchant>();
  if (unique.length === 0) return out;

  try {
    const rows = await db
      .select()
      .from(cardMerchants)
      .where(and(inArray(cardMerchants.merchantKey, unique), eq(cardMerchants.isActive, true)));
    for (const row of rows) out.set(row.merchantKey, toPublicMerchant(row));
  } catch (error) {
    /*
     * An empty map, not an exception.
     *
     * The caller is serving a customer their transaction history. If the brand
     * table is unreachable the history is still correct and still worth showing —
     * it just shows drawn tiles. Failing the whole request to protect a logo would
     * be the wrong trade.
     */
    console.error(
      "[cardMerchants] brand lookup failed; falling back to drawn tiles:",
      error instanceof Error ? error.message : error,
    );
  }
  return out;
}

export interface MerchantResolveOutcome {
  /** Rows examined. */
  examined: number;
  /** Rows that got a domain and logo URLs. */
  resolved: number;
  /** Rows searched where nothing met the corroboration bar. */
  unresolved: number;
  /** Rows left alone — operator-owned, or provider unconfigured. */
  skipped: number;
}

/**
 * Resolve domains and compose logo URLs for merchants that need it.
 *
 * Rate-limited by construction: `limit` caps the work per pass and each lookup is
 * awaited in sequence with a small gap. Brandfetch's search endpoint publishes no
 * rate-limit headers — verified, there are none on the response — so there is no
 * budget to read and the only responsible option is to stay obviously modest
 * rather than to discover the ceiling by hitting it.
 *
 * Never throws: it runs on a timer and a logo job must not be able to take
 * anything else down.
 */
export async function resolveOutstandingMerchants(
  opts: { limit?: number; force?: boolean } = {},
): Promise<MerchantResolveOutcome> {
  const limit = Math.max(1, Math.min(opts.limit ?? 25, 200));
  const outcome: MerchantResolveOutcome = { examined: 0, resolved: 0, unresolved: 0, skipped: 0 };

  let rows: CardMerchant[];
  try {
    const staleBefore = new Date(Date.now() - RETRY_UNRESOLVED_MS);
    rows = await db
      .select()
      .from(cardMerchants)
      .where(
        opts.force
          ? eq(cardMerchants.isActive, true)
          : and(
              eq(cardMerchants.isActive, true),
              or(
                // Never attempted.
                isNull(cardMerchants.resolvedAt),
                // Attempted, found nothing, and long enough ago to be worth a retry.
                and(isNull(cardMerchants.domain), lt(cardMerchants.resolvedAt, staleBefore)),
                // Resolved to a domain but the logo URLs were never composed —
                // the shape of bug that left `logo_url_dark` empty across every
                // biller row for two deploys.
                and(sql`${cardMerchants.domain} IS NOT NULL`, isNull(cardMerchants.logoUrl)),
              ),
            ),
      )
      // Busiest merchants first: the ones the most customers will actually see.
      .orderBy(desc(cardMerchants.seenCount), asc(cardMerchants.id))
      .limit(limit);
  } catch (error) {
    console.error(
      "[cardMerchants] could not load the resolution queue:",
      error instanceof Error ? error.message : error,
    );
    return outcome;
  }

  outcome.examined = rows.length;

  for (const row of rows) {
    /*
     * An operator-supplied logo is never touched.
     *
     * `logo_ok === true` means a human pasted a URL, usually because no brand index
     * has this merchant. That is a stronger claim than anything resolution can
     * make, and overwriting it would silently undo somebody's work.
     */
    if (row.logoOk === true && isRenderableLogoUrl(row.logoUrl)) {
      outcome.skipped += 1;
      continue;
    }
    if (row.resolutionSource === "operator") {
      outcome.skipped += 1;
      continue;
    }

    try {
      /*
       * A domain already on the row is reused rather than re-searched. This covers
       * the "resolved but URLs missing" case above, and means an operator who set
       * only the domain gets logo URLs composed for them.
       */
      const existing = normaliseDomain(row.domain);
      const match = existing
        ? { domain: existing, source: row.resolutionSource ?? "operator", score: null, reviewNeeded: row.reviewNeeded }
        : await resolveMerchantDomain(
            parseMerchantDescriptor(row.sampleDescriptor ?? row.label),
          );

      if (!match.domain) {
        await db
          .update(cardMerchants)
          .set({
            resolutionSource: "unresolved",
            resolutionScore: match.score !== null ? match.score.toFixed(2) : null,
            resolvedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(cardMerchants.id, row.id));
        outcome.unresolved += 1;
        continue;
      }

      /*
       * Compose only. No probe — Brandfetch blocks datacenter requests to the CDN,
       * so a HEAD here would report failure for every merchant while the logos
       * render fine on real handsets. Full reasoning in `billers/brandLogo.ts`.
       */
      const light = buildLogoUrl(match.domain);
      const dark = buildLogoUrl(match.domain, "dark");

      await db
        .update(cardMerchants)
        .set({
          domain: match.domain,
          logoUrl: light,
          logoUrlDark: dark,
          // Null, not true: nothing here verified anything, and `true` is reserved
          // for "a human vouched".
          logoOk: null,
          logoCheckedAt: light ? new Date() : null,
          resolutionSource: match.source,
          resolutionScore: match.score !== null ? match.score.toFixed(2) : null,
          resolvedAt: new Date(),
          reviewNeeded: match.reviewNeeded,
          updatedAt: new Date(),
        })
        .where(eq(cardMerchants.id, row.id));

      if (light) outcome.resolved += 1;
      else outcome.skipped += 1; // domain found but Brandfetch unconfigured

      // Deliberately modest pacing against an endpoint with no published limits.
      await new Promise((resolve) => setTimeout(resolve, 150));
    } catch (error) {
      console.error(
        `[cardMerchants] resolution failed for "${row.merchantKey}":`,
        error instanceof Error ? error.message : error,
      );
      outcome.skipped += 1;
    }
  }

  if (!brandfetchEnabled && outcome.examined > 0) {
    console.warn(
      "[cardMerchants] BRANDFETCH_CLIENT_ID is unset — domains resolve but no logo URL can be composed",
    );
  }

  return outcome;
}

/**
 * The admin review queue.
 *
 * Prefers rows flagged `reviewNeeded` (the weaker prefix matches), then unresolved
 * rows with the most sightings — which is the correct priority order, because an
 * unresolved merchant a thousand customers see matters more than a wrong logo one
 * customer sees.
 */
export async function listMerchantsForReview(limit = 50): Promise<CardMerchant[]> {
  return db
    .select()
    .from(cardMerchants)
    .orderBy(desc(cardMerchants.reviewNeeded), desc(cardMerchants.seenCount))
    .limit(Math.max(1, Math.min(limit, 200)));
}

/**
 * Correct a merchant by hand.
 *
 * Anything a human sets here outranks resolution permanently: `resolutionSource`
 * becomes `operator` and `reviewNeeded` clears, which together make
 * `resolveOutstandingMerchants` skip the row forever after. That is the point — an
 * operator who fixes a wrong logo should not have to fix it again next week.
 */
export async function updateMerchant(
  merchantKey: string,
  patch: { label?: string; domain?: string | null; logoUrl?: string | null; isActive?: boolean },
  adminId: string,
): Promise<CardMerchant | undefined> {
  const set: Record<string, unknown> = {
    updatedBy: adminId,
    updatedAt: new Date(),
    resolutionSource: "operator",
    reviewNeeded: false,
  };

  if (patch.label !== undefined) {
    const label = String(patch.label ?? "").trim();
    if (!label) {
      throw Object.assign(new Error("A merchant label cannot be empty."), {
        code: "MERCHANT_LABEL_REQUIRED",
      });
    }
    set.label = label;
    // Keep the drawn tile consistent with the corrected name, or a merchant
    // renamed from "Amzn Mktp" to "Amazon" would keep showing "AM".
    set.mark = markFor(label);
  }

  if (patch.isActive !== undefined) set.isActive = patch.isActive;

  if (patch.domain !== undefined) {
    const domain = normaliseDomain(patch.domain);
    set.domain = domain;
    /*
     * Compose immediately rather than waiting for the next scheduled pass, so an
     * operator sees the result of their edit at once. Without this the admin panel
     * would show the corrected domain next to the OLD logo, which reads as the
     * edit having failed.
     */
    set.logoUrl = domain ? buildLogoUrl(domain) : null;
    set.logoUrlDark = domain ? buildLogoUrl(domain, "dark") : null;
    set.logoOk = null;
    set.logoCheckedAt = domain ? new Date() : null;
    set.resolvedAt = new Date();
  }

  if (patch.logoUrl !== undefined) {
    const manual = String(patch.logoUrl ?? "").trim();
    if (manual && !isRenderableLogoUrl(manual)) {
      /*
       * Refused, not stored. An http:// image is blocked by App Transport Security
       * on iOS and by cleartext policy on Android, so it would look correct in the
       * admin panel and be a blank tile on every device.
       */
      throw Object.assign(new Error("A logo URL must be an absolute https:// address."), {
        code: "LOGO_URL_NOT_HTTPS",
      });
    }
    set.logoUrl = manual || null;
    // True means a human vouched; the refresh job respects it and will not
    // overwrite.
    set.logoOk = manual ? true : null;
    set.logoCheckedAt = manual ? new Date() : null;
  }

  const [row] = await db
    .update(cardMerchants)
    .set(set)
    .where(eq(cardMerchants.merchantKey, merchantKey))
    .returning();
  return row;
}
