/**
 * Shared plumbing for the admin API's read endpoints.
 *
 * Three things live here because getting any of them slightly different per endpoint
 * is how an admin console becomes untrustworthy:
 *
 *   1. PAGINATION. Every admin list is potentially large and is read while somebody
 *      is investigating an incident, so paging has to be stable — a purely
 *      offset-based scheme shifts under inserts and silently skips rows, which for a
 *      reconciliation queue means an operator can page past the discrepancy they
 *      were looking for.
 *
 *   2. THE ENVIRONMENT. Staff have no environment of their own (see
 *      `PlatformStaffActor`), so admin endpoints that read environment-scoped data
 *      take it as an explicit parameter. It defaults to the deployment's own
 *      environment rather than to "all", because a figure that silently mixed
 *      sandbox and production rows would be worse than no figure.
 *
 *   3. MONEY. Amounts cross the wire as integer minor units with their currency,
 *      never as a formatted string or a float. The console formats; the API states.
 */
import { z } from "zod";
import { errors } from "../http/errors.js";
import type { DataEnvironment } from "../config/env.js";
import type { RequestContext } from "../http/pipeline.js";

// ---------------------------------------------------------------------------
// Pagination
// ---------------------------------------------------------------------------

export const ADMIN_DEFAULT_LIMIT = 50;
export const ADMIN_MAX_LIMIT = 200;

export interface AdminPage {
  readonly limit: number;
  /**
   * Exclusive upper bound on the internal row id.
   *
   * Keyset paging rather than OFFSET: the cursor names the last row already seen,
   * so inserts during paging cannot shift the window. `undefined` means the first
   * page. The value is an internal id, which is why it is never echoed to a
   * caller as an identifier — only as an opaque `nextCursor`.
   */
  readonly before?: number;
}

/**
 * The shared query schema for admin lists.
 *
 * `.strict()` matters here as much as on a body: an operator who mistypes
 * `stauts=failed` and gets an unfiltered list back will read it as "there are no
 * failures", which is the opposite of the truth.
 */
export const adminListQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(ADMIN_MAX_LIMIT).optional(),
    cursor: z.coerce.number().int().positive().optional(),
    environment: z.enum(["sandbox", "production"]).optional(),
  })
  .strict();

export function adminPage(context: RequestContext): AdminPage {
  const rawLimit = context.request.query.get("limit");
  const rawCursor = context.request.query.get("cursor");

  const limit = rawLimit
    ? Math.min(Math.max(Number(rawLimit), 1), ADMIN_MAX_LIMIT)
    : ADMIN_DEFAULT_LIMIT;

  if (!rawCursor) return { limit };

  const before = Number(rawCursor);
  if (!Number.isInteger(before) || before <= 0) {
    // Refused rather than ignored. A malformed cursor that silently returned page
    // one would make an operator believe they had reached the end of a queue.
    throw errors.validation("cursor must be a positive integer from a previous response.");
  }
  return { limit, before };
}

/**
 * The list envelope every admin read returns.
 *
 * `hasMore` is derived by asking for one row more than the page size and checking
 * whether it arrived, rather than by comparing the row count to the limit. The
 * comparison version reports `hasMore: true` on an exactly-full final page, so an
 * operator following the cursor makes one pointless request and — worse — a
 * dashboard that renders "more results" is lying about the data existing.
 */
export interface AdminList<T> {
  readonly items: readonly T[];
  readonly hasMore: boolean;
  readonly nextCursor: number | null;
}

export function adminList<T>(
  rows: readonly (T & { readonly cursor: number })[],
  limit: number,
): AdminList<Omit<T, "cursor">> {
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];

  return {
    items: page.map(({ cursor: _cursor, ...rest }) => rest) as readonly Omit<T, "cursor">[],
    hasMore,
    nextCursor: hasMore && last ? last.cursor : null,
  };
}

/** Ask for one more than the page needs, so `hasMore` is observed and not inferred. */
export function fetchLimit(page: AdminPage): number {
  return page.limit + 1;
}

// ---------------------------------------------------------------------------
// Environment
// ---------------------------------------------------------------------------

/**
 * Which environment's data this request is about.
 *
 * Defaults to the deployment's own. Note what is deliberately NOT offered: there is
 * no "all environments" option. Sandbox and production figures must never be summed
 * — a dashboard total that included test payments would misstate the platform's
 * volume, and an operator has no way to notice from the number itself.
 */
export function adminEnvironment(context: RequestContext): DataEnvironment {
  const requested = context.request.query.get("environment");
  if (!requested) return context.deps.environment;
  if (requested !== "sandbox" && requested !== "production") {
    throw errors.validation('environment must be "sandbox" or "production".');
  }
  return requested;
}

// ---------------------------------------------------------------------------
// Serialisation
// ---------------------------------------------------------------------------

/**
 * A money figure on the wire.
 *
 * Always minor units and always with its currency. The currency travels with the
 * amount because a bare number is ambiguous the moment a second currency is
 * enabled, and USD/EUR/GBP are represented in the schema already — a console that
 * assumed NGN would misread them silently rather than failing.
 */
export interface AdminMoney {
  readonly minor: number;
  readonly currency: string;
}

export function money(minor: number | string | null, currency: string | null): AdminMoney | null {
  if (minor === null || currency === null) return null;
  // Postgres BIGINT arrives as a string through some drivers; Number is exact to
  // 2^53-1 and `assertSafeMinor` in the money module owns the wider question.
  return { minor: typeof minor === "string" ? Number(minor) : minor, currency };
}

/** A timestamp on the wire: ISO 8601 in UTC, or null. Never a locale format. */
export function iso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function int(value: number | string | null | undefined): number {
  if (value === null || value === undefined) return 0;
  return typeof value === "string" ? Number(value) : value;
}
