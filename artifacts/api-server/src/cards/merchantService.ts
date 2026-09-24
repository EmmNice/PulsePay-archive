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

const RETRY_UNRESOLVED_MS = 7 * 24 * 60 * 60 * 1000;

export interface PublicCardMerchant {
  key: string;
  label: string;
  logoUrl: string | null;
  logoUrlDark: string | null;
  mark: string | null;
  bg: string | null;
  fg: string | null;
}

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
    console.error(
      "[cardMerchants] brand lookup failed; falling back to drawn tiles:",
      error instanceof Error ? error.message : error,
    );
  }
  return out;
}

export interface MerchantResolveOutcome {
  examined: number;
  resolved: number;
  unresolved: number;
  skipped: number;
}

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
                isNull(cardMerchants.resolvedAt),
                and(isNull(cardMerchants.domain), lt(cardMerchants.resolvedAt, staleBefore)),
                and(sql`${cardMerchants.domain} IS NOT NULL`, isNull(cardMerchants.logoUrl)),
              ),
            ),
      )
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
    if (row.logoOk === true && isRenderableLogoUrl(row.logoUrl)) {
      outcome.skipped += 1;
      continue;
    }
    if (row.resolutionSource === "operator") {
      outcome.skipped += 1;
      continue;
    }

    try {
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

      const light = buildLogoUrl(match.domain);
      const dark = buildLogoUrl(match.domain, "dark");

      await db
        .update(cardMerchants)
        .set({
          domain: match.domain,
          logoUrl: light,
          logoUrlDark: dark,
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
      else outcome.skipped += 1;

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

export async function listMerchantsForReview(limit = 50): Promise<CardMerchant[]> {
  return db
    .select()
    .from(cardMerchants)
    .orderBy(desc(cardMerchants.reviewNeeded), desc(cardMerchants.seenCount))
    .limit(Math.max(1, Math.min(limit, 200)));
}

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
    set.mark = markFor(label);
  }

  if (patch.isActive !== undefined) set.isActive = patch.isActive;

  if (patch.domain !== undefined) {
    const domain = normaliseDomain(patch.domain);
    set.domain = domain;
    set.logoUrl = domain ? buildLogoUrl(domain) : null;
    set.logoUrlDark = domain ? buildLogoUrl(domain, "dark") : null;
    set.logoOk = null;
    set.logoCheckedAt = domain ? new Date() : null;
    set.resolvedAt = new Date();
  }

  if (patch.logoUrl !== undefined) {
    const manual = String(patch.logoUrl ?? "").trim();
    if (manual && !isRenderableLogoUrl(manual)) {
      throw Object.assign(new Error("A logo URL must be an absolute https:// address."), {
        code: "LOGO_URL_NOT_HTTPS",
      });
    }
    set.logoUrl = manual || null;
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
