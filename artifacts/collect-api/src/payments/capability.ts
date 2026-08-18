/**
 * Currency and payment-method capability resolution.
 *
 * TWO SEPARATE QUESTIONS, DELIBERATELY NOT ONE
 *
 *   1. Is a currency ENABLED for collection?  Read from `currency_config`. NGN is on;
 *      USD/EUR/GBP are represented (so historical rows in them stay readable) but
 *      disabled. Enabling one is a configuration change — a row update — not a code
 *      change, which is the whole point of storing it rather than hard-coding it.
 *
 *   2. May a (provider, environment, currency, method) collection be ATTEMPTED?  Read
 *      from `provider_capabilities`, which is the single record of what Flutterwave has
 *      actually confirmed for our account. A capability we have not confirmed is simply
 *      ABSENT from that table, and the table is seeded empty on purpose.
 *
 * WHAT AN ABSENT CAPABILITY MEANS, BY ENVIRONMENT
 *
 *   An absent row means "unconfirmed". In PRODUCTION an unconfirmed capability is
 *   refused: we do not move real money on an assumption about what the provider
 *   supports, and enabling it later is a matter of inserting a confirmed row once
 *   Flutterwave tells us (FLW-METHODS / FLW-CRED), with no engine change. In SANDBOX a
 *   collection is permitted so a merchant can integrate and test against the provider
 *   sandbox — the adapter's own declared technical capability still gates the actual
 *   provider call, so nothing is faked, and no real money is involved.
 *
 *   The result: `provider_capabilities` stays empty until a real confirmation exists,
 *   production collection in an unconfirmed capability is blocked rather than assumed,
 *   and the sandbox integration path that the test suite exercises keeps working.
 */
import { and, eq } from "drizzle-orm";
import type { CollectDatabase } from "../db/client.js";
import type { CollectionProvider } from "../providers/CollectionProvider.js";
import type { DataEnvironment } from "../config/env.js";
import { errors } from "../http/errors.js";
import * as schema from "../db/schema/index.js";
import { type CurrencyCode, allCurrencies } from "../money/index.js";

/** The minimum an operation needs to resolve capability. */
export interface CapabilityDeps {
  readonly db: CollectDatabase;
  readonly provider: CollectionProvider;
}

export interface CurrencyConfigView {
  readonly currency: CurrencyCode;
  readonly exponent: number;
  readonly enabled: boolean;
  readonly symbol: string;
  readonly name: string;
  readonly minorUnit: string;
  readonly minimumAmountMinor: number | null;
  readonly maximumAmountMinor: number | null;
}

/**
 * Every currency the platform represents, each flagged enabled or not.
 *
 * Disabled currencies are RETURNED, not omitted: a frontend showing "NGN, and USD/EUR/GBP
 * coming soon" is honest, and hiding them would make the represented-but-disabled state
 * invisible. The display metadata (symbol, name, minor unit) comes from the currency
 * registry; enablement and bounds come from the database.
 */
export async function listCurrencyConfig(deps: CapabilityDeps): Promise<CurrencyConfigView[]> {
  const rows = await deps.db.withService(async ({ tx }) =>
    tx.select().from(schema.currencyConfig),
  );
  const byCode = new Map(rows.map((row) => [row.currency, row]));
  return allCurrencies().map((def) => {
    const row = byCode.get(def.code);
    return {
      currency: def.code,
      exponent: row?.exponent ?? def.exponent,
      enabled: row?.enabled ?? false,
      symbol: def.symbol,
      name: def.name,
      minorUnit: def.minorUnit,
      minimumAmountMinor: row?.minimumAmountMinor ?? null,
      maximumAmountMinor: row?.maximumAmountMinor ?? null,
    };
  });
}

/**
 * Refuse a currency the platform is represented for but has not enabled.
 *
 * Reads `currency_config` rather than a constant. A disabled currency fails with a clear
 * reason instead of a foreign-key error from three layers down, and enabling one is a
 * configuration change. Used where only the currency matters (a payment link is a
 * template; the method is chosen when the payment is actually created).
 */
export async function assertCurrencyEnabled(
  deps: CapabilityDeps,
  currency: CurrencyCode,
): Promise<void> {
  const enabled = await deps.db.withService(async ({ tx }) => {
    const rows = await tx
      .select({ enabled: schema.currencyConfig.enabled })
      .from(schema.currencyConfig)
      .where(eq(schema.currencyConfig.currency, currency))
      .limit(1);
    return rows[0]?.enabled ?? false;
  });
  if (!enabled) {
    throw errors.validation(
      `${currency} is represented but not enabled for collection on this platform.`,
    );
  }
}

export type CapabilityDenialCode =
  | "currency_disabled"
  | "capability_disabled"
  | "capability_unconfirmed";

export type CapabilityDecision =
  | { readonly allowed: true; readonly confirmed: boolean }
  | { readonly allowed: false; readonly code: CapabilityDenialCode; readonly reason: string };

export interface CollectionCapabilityRequest {
  readonly currency: CurrencyCode;
  /** The `payment_methods.code`, e.g. `bank_transfer`. */
  readonly method: string;
  readonly environment: DataEnvironment;
}

/**
 * Decide whether a collection may be attempted, without moving anything.
 *
 * The order matters: currency enablement first (the cheaper, broader gate and the one a
 * merchant most often trips), then the provider capability confirmation.
 */
export async function resolveCollectionCapability(
  deps: CapabilityDeps,
  request: CollectionCapabilityRequest,
): Promise<CapabilityDecision> {
  return deps.db.withService(async ({ tx }) => {
    const currencyRows = await tx
      .select({ enabled: schema.currencyConfig.enabled })
      .from(schema.currencyConfig)
      .where(eq(schema.currencyConfig.currency, request.currency))
      .limit(1);
    if (!(currencyRows[0]?.enabled ?? false)) {
      return {
        allowed: false,
        code: "currency_disabled",
        reason: `${request.currency} is represented but not enabled for collection on this platform.`,
      };
    }

    const capabilityRows = await tx
      .select({ enabled: schema.providerCapabilities.enabled })
      .from(schema.providerCapabilities)
      .where(
        and(
          eq(schema.providerCapabilities.provider, deps.provider.name),
          eq(schema.providerCapabilities.environment, request.environment),
          eq(schema.providerCapabilities.currency, request.currency),
          eq(schema.providerCapabilities.paymentMethodCode, request.method),
        ),
      )
      .limit(1);

    if (capabilityRows.length > 0) {
      // A row is authoritative: the capability has been considered for this account.
      if (!capabilityRows[0]!.enabled) {
        return {
          allowed: false,
          code: "capability_disabled",
          reason:
            `${request.method} collection in ${request.currency} is not enabled for ` +
            `${deps.provider.name} in ${request.environment}.`,
        };
      }
      return { allowed: true, confirmed: true };
    }

    /*
     * No row: the capability is UNCONFIRMED for this account.
     *
     * Production refuses it — we do not move real money on an unconfirmed provider
     * capability, and the honest fix is a confirmed `provider_capabilities` row once
     * Flutterwave discloses support (FLW-METHODS / FLW-CRED), which needs no code change.
     * Sandbox permits it so integration can proceed; the adapter's declared technical
     * capability still gates the real provider call downstream.
     */
    if (request.environment === "production") {
      return {
        allowed: false,
        code: "capability_unconfirmed",
        reason:
          `${request.method} collection in ${request.currency} has not been confirmed for ` +
          `${deps.provider.name} in production. It becomes available when a provider ` +
          `capability is confirmed and recorded — see docs/payment-collection/` +
          `EXTERNAL-DEPENDENCIES.md → FLW-METHODS and FLW-CRED.`,
      };
    }
    return { allowed: true, confirmed: false };
  });
}

/**
 * Throwing form, for the collection path.
 *
 * A disabled currency is a client error (400): the merchant asked for something the
 * platform does not offer and the reason is theirs to see. An unconfirmed or disabled
 * capability is a 501 naming what must be resolved — it is a configuration state, not a
 * malformed request, the same posture the provider split refusal takes.
 */
export async function assertCollectionAllowed(
  deps: CapabilityDeps,
  request: CollectionCapabilityRequest,
): Promise<void> {
  const decision = await resolveCollectionCapability(deps, request);
  if (decision.allowed) return;
  if (decision.code === "currency_disabled") throw errors.validation(decision.reason);
  throw errors.notImplemented(decision.reason);
}
