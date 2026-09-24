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

export interface PublicBillerBrand {
  id: string;
  kind: string;
  label: string;
  hint: string | null;
  logoUrl: string | null;
  logoUrlDark: string | null;
  mark: string | null;
  bg: string | null;
  fg: string | null;
}

export function toPublicBrand(row: BillerBrand): PublicBillerBrand {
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

export async function listBrands(): Promise<PublicBillerBrand[]> {
  const rows = await db
    .select()
    .from(billerBrands)
    .where(eq(billerBrands.isActive, true))
    .orderBy(asc(billerBrands.kind), asc(billerBrands.sortOrder));
  return rows.map(toPublicBrand);
}

export interface RefreshOutcome {
  composed: number;
  skipped: number;
}

export async function refreshBrandLogos(opts: { force?: boolean } = {}): Promise<RefreshOutcome> {
  const outcome: RefreshOutcome = { composed: 0, skipped: 0 };

  const rows = await db.select().from(billerBrands).where(eq(billerBrands.isActive, true));

  if (!brandfetchEnabled) {
    outcome.skipped = rows.length;
    return outcome;
  }

  for (const row of rows) {
    if (isRenderableLogoUrl(row.customLogoUrl)) {
      outcome.skipped += 1;
      continue;
    }
    if (!opts.force && !shouldResolveLogo(row)) {
      outcome.skipped += 1;
      continue;
    }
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
        logoOk: null,
        logoCheckedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(billerBrands.id, row.id));

    outcome.composed += 1;
  }

  return outcome;
}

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
      throw Object.assign(new Error("A logo URL must be an absolute https:// address."), {
        code: "LOGO_URL_NOT_HTTPS",
      });
    }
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
