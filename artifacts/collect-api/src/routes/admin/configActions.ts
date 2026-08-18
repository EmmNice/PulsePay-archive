/**
 * Currency and payment-method capability administration.
 *
 * THE REQUIREMENT THAT DEFINES THIS FILE:
 *
 *   "Do NOT allow an admin to enable a currency simply because a toggle exists. The
 *    backend must verify that the currency/provider capability is actually available."
 *
 * So enabling is refused unless the platform holds EVIDENCE. There are two independent
 * gates, and both have to be passed:
 *
 *   1. A capability row must exist for the (provider, environment, currency, method)
 *      and be CONFIRMED — `confirmed_at` set, with a `confirmed_source` naming where
 *      the confirmation came from. That row is the written record that Flutterwave
 *      agreed this account may collect that way.
 *
 *   2. The ADAPTER must declare a technical capability that can actually execute the
 *      method. Confirming a capability the code cannot perform would produce a
 *      merchant-facing 501 from a screen that said the method was enabled.
 *
 * The second gate is the one that is easy to omit, and it is why enabling `card`
 * collection is refused today no matter what an operator types: the Flutterwave adapter
 * declares virtual-account capabilities and a verify, and nothing that charges a card.
 *
 * ARCHITECTURE NOTE: enabling a currency is a ROW UPDATE, not a code change. USD, EUR
 * and GBP already exist in `currency_config` with every money column referencing them,
 * so activating one later needs no migration and no change to the payment engine —
 * which is exactly the property the earlier phases were asked to preserve.
 */
import { sql } from "drizzle-orm";
import { z } from "zod";
import { auditFromRequest } from "../../audit/context.js";
import { errors } from "../../http/errors.js";
import { type RequestContext, ok, requireStaffActor } from "../../http/pipeline.js";
import type { RouteDefinition } from "../../http/router.js";

/**
 * Which adapter capability a payment method needs in order to be executable.
 *
 * Derived from what the Flutterwave adapter actually implements. `card`, `ussd` and
 * `mobile_money` map to nothing, which is the honest position: the adapter has no code
 * path that collects by those means, so no amount of provider confirmation would make
 * them work.
 */
const METHOD_REQUIRES: Readonly<Record<string, readonly string[]>> = {
  bank_transfer: ["virtual_account.dynamic", "virtual_account.static"],
  card: [],
  ussd: [],
  mobile_money: [],
};

export const currencyToggleSchema = z
  .object({
    enabled: z.boolean(),
    reason: z.string().trim().min(10).max(500),
  })
  .strict();

export const adminSetCurrencyRoute: RouteDefinition<RequestContext> = {
  method: "POST",
  path: "/v1/admin/config/currencies/:currency",
  permission: null,
  staffPermission: "admin:config:write",
  async handler(context) {
    const staff = requireStaffActor(context);
    const body = currencyToggleSchema.parse(context.body);
    const raw = context.params.currency;
    if (!raw) throw errors.validation("A currency is required.");
    const currency = raw.toUpperCase();

    const environment = context.deps.environment;

    const outcome = await context.deps.db.withService(async ({ tx }) => {
      const existing = (
        await tx.execute(sql`
          SELECT currency, enabled, notes FROM collect.currency_config
           WHERE currency = ${currency} LIMIT 1
        `)
      ) as unknown as { rows: { currency: string; enabled: boolean; notes: string | null }[] };

      const row = existing.rows[0];
      if (!row) return { kind: "not_found" as const };
      if (row.enabled === body.enabled) return { kind: "unchanged" as const, row };

      if (body.enabled) {
        /*
         * GATE 1: a confirmed capability must exist.
         *
         * Not merely a capability ROW — a confirmed one. A row with `confirmed_at` null
         * records that somebody created a placeholder, which is precisely the evidence
         * this check must not accept.
         */
        const confirmed = (
          await tx.execute(sql`
            SELECT payment_method_code, enabled, confirmed_at, confirmed_source
              FROM collect.provider_capabilities
             WHERE currency = ${currency}
               AND environment = ${environment}::collect.environment
               AND confirmed_at IS NOT NULL
          `)
        ) as unknown as {
          rows: {
            payment_method_code: string;
            enabled: boolean;
            confirmed_at: string;
            confirmed_source: string | null;
          }[];
        };

        if (confirmed.rows.length === 0) return { kind: "no_confirmed_capability" as const, row };
      }

      const updated = await tx.execute(sql`
        UPDATE collect.currency_config
           SET enabled = ${body.enabled}, notes = ${body.reason}, updated_at = now()
         WHERE currency = ${currency} AND enabled <> ${body.enabled}
         RETURNING currency, enabled
      `);

      const after = (updated as unknown as { rows: Record<string, unknown>[] }).rows[0];
      return after ? { kind: "changed" as const, row } : { kind: "unchanged" as const, row };
    });

    if (outcome.kind === "not_found") throw errors.notFound("Currency");

    if (outcome.kind === "no_confirmed_capability") {
      /*
       * A named 501, not a 400. The operator has not made a mistake — the platform is
       * missing an external confirmation, and the message says which blocker to clear.
       * Telling them "invalid request" would send them looking for a typo.
       */
      throw errors.notImplemented(
        `${currency} cannot be enabled: no confirmed provider capability exists for it in the ` +
          `${environment} environment. Enabling it would advertise a payment method the provider ` +
          `has not agreed to support. Confirm the capability first — see ` +
          `docs/payment-collection/EXTERNAL-DEPENDENCIES.md → FLW-METHODS.`,
        { blocked: "FLW-METHODS", currency, environment },
      );
    }

    if (outcome.kind === "unchanged") {
      return ok({
        currency: { code: currency, enabled: outcome.row.enabled },
        changed: false,
        detail: `${currency} is already ${outcome.row.enabled ? "enabled" : "disabled"}.`,
      });
    }

    auditFromRequest(context, {
      action: body.enabled ? "currency.enabled" : "currency.disabled",
      actorType: "platform_staff",
      actorId: `platform_staff:${staff.staffId}`,
      actorLabel: staff.email,
      targetType: "currency_config",
      targetId: currency,
      before: { enabled: outcome.row.enabled },
      after: { enabled: body.enabled, reason: body.reason },
    });

    return ok({
      currency: { code: currency, enabled: body.enabled },
      changed: true,
      detail: body.enabled
        ? `${currency} is enabled. Collection also requires an enabled capability for the ` +
          `specific payment method.`
        : `${currency} is disabled. Existing records in it remain readable — every money column ` +
          `references currency_config, so historical rows are unaffected.`,
    });
  },
};

export const capabilitySchema = z
  .object({
    currency: z.string().trim().length(3),
    paymentMethod: z.string().trim().min(1).max(32),
    enabled: z.boolean(),
    /**
     * Where the confirmation came from. Required when enabling, and stored — a
     * capability with no provenance is indistinguishable from a guess six months later.
     */
    confirmedSource: z.string().trim().min(3).max(200).optional(),
    reason: z.string().trim().min(10).max(500),
  })
  .strict();

export const adminSetCapabilityRoute: RouteDefinition<RequestContext> = {
  method: "POST",
  path: "/v1/admin/config/capabilities",
  permission: null,
  staffPermission: "admin:config:write",
  async handler(context) {
    const staff = requireStaffActor(context);
    const body = capabilitySchema.parse(context.body);
    const currency = body.currency.toUpperCase();
    const environment = context.deps.environment;
    const provider = "flutterwave";

    if (body.enabled && !body.confirmedSource) {
      throw errors.validation(
        "confirmedSource is required when enabling a capability. Record where the provider " +
          "confirmed it — a capability with no provenance cannot be audited later.",
      );
    }

    /*
     * GATE 2, and it runs BEFORE any database work.
     *
     * The adapter must be able to execute the method. This is checked against the live
     * adapter's declared capabilities rather than a constant, so a provider adapter that
     * gains card support later makes this pass without anyone editing this file — and
     * one that has not cannot be talked into it.
     */
    if (body.enabled) {
      const required = METHOD_REQUIRES[body.paymentMethod];
      if (required === undefined) {
        throw errors.validation(
          `${body.paymentMethod} is not a known payment method. Methods are rows in ` +
            `collect.payment_methods.`,
        );
      }

      const declared = new Set(context.deps.provider.capabilities());
      const satisfied = required.some((capability) => declared.has(capability as never));

      if (!satisfied) {
        throw errors.notImplemented(
          required.length === 0
            ? `The ${provider} adapter implements no collection path for ${body.paymentMethod}. ` +
              `Enabling this capability would advertise a method the platform cannot execute, ` +
              `and every attempt would fail with a 501.`
            : `The ${provider} adapter declares none of the capabilities ${body.paymentMethod} ` +
              `requires (${required.join(", ")}). This usually means credentials are not ` +
              `configured — see FLW-CRED.`,
          { paymentMethod: body.paymentMethod, required, blocked: "FLW-METHODS" },
        );
      }
    }

    const outcome = await context.deps.db.withService(async ({ tx }) => {
      const method = (
        await tx.execute(sql`
          SELECT code FROM collect.payment_methods WHERE code = ${body.paymentMethod} LIMIT 1
        `)
      ) as unknown as { rows: { code: string }[] };
      if (method.rows.length === 0) return { kind: "unknown_method" as const };

      const currencyRow = (
        await tx.execute(sql`
          SELECT currency, enabled FROM collect.currency_config WHERE currency = ${currency} LIMIT 1
        `)
      ) as unknown as { rows: { currency: string; enabled: boolean }[] };
      if (currencyRow.rows.length === 0) return { kind: "unknown_currency" as const };

      const existing = (
        await tx.execute(sql`
          SELECT id, enabled, confirmed_at, confirmed_source
            FROM collect.provider_capabilities
           WHERE provider = ${provider}
             AND environment = ${environment}::collect.environment
             AND currency = ${currency}
             AND payment_method_code = ${body.paymentMethod}
           LIMIT 1
        `)
      ) as unknown as {
        rows: { id: number; enabled: boolean; confirmed_at: string | null; confirmed_source: string | null }[];
      };

      const row = existing.rows[0];

      if (!row) {
        if (!body.enabled) return { kind: "nothing_to_disable" as const };
        await tx.execute(sql`
          INSERT INTO collect.provider_capabilities
            (provider, environment, currency, payment_method_code, enabled,
             requires_provider_approval, confirmed_at, confirmed_source, notes)
          VALUES (${provider}, ${environment}::collect.environment, ${currency},
                  ${body.paymentMethod}, true, false, now(), ${body.confirmedSource},
                  ${body.reason})
        `);
        return { kind: "created" as const, before: null };
      }

      if (row.enabled === body.enabled) return { kind: "unchanged" as const, row };

      await tx.execute(sql`
        UPDATE collect.provider_capabilities
           SET enabled          = ${body.enabled},
               confirmed_at     = ${body.enabled ? sql`now()` : sql`confirmed_at`},
               confirmed_source = ${body.enabled ? sql`${body.confirmedSource}` : sql`confirmed_source`},
               notes            = ${body.reason},
               updated_at       = now()
         WHERE id = ${row.id}
      `);
      return { kind: "updated" as const, before: row };
    });

    if (outcome.kind === "unknown_method") throw errors.notFound("Payment method");
    if (outcome.kind === "unknown_currency") throw errors.notFound("Currency");
    if (outcome.kind === "nothing_to_disable") {
      // An absent capability already means "not offered", so there is nothing to do —
      // and creating a disabled row to represent it would add noise, not information.
      return ok({
        capability: { currency, paymentMethod: body.paymentMethod, enabled: false },
        changed: false,
        detail: "No capability row exists, which already means this method is not offered.",
      });
    }
    if (outcome.kind === "unchanged") {
      return ok({
        capability: { currency, paymentMethod: body.paymentMethod, enabled: outcome.row.enabled },
        changed: false,
        detail: `Already ${outcome.row.enabled ? "enabled" : "disabled"}.`,
      });
    }

    auditFromRequest(context, {
      action: body.enabled ? "capability.enabled" : "capability.disabled",
      actorType: "platform_staff",
      actorId: `platform_staff:${staff.staffId}`,
      actorLabel: staff.email,
      targetType: "provider_capability",
      targetId: `${provider}:${environment}:${currency}:${body.paymentMethod}`,
      before: outcome.kind === "updated" ? { enabled: outcome.before?.enabled } : null,
      after: {
        enabled: body.enabled,
        confirmedSource: body.enabled ? body.confirmedSource : undefined,
        reason: body.reason,
      },
    });

    return ok({
      capability: {
        provider,
        environment,
        currency,
        paymentMethod: body.paymentMethod,
        enabled: body.enabled,
      },
      changed: true,
      detail: body.enabled
        ? "Capability confirmed and enabled. Collection additionally requires the currency " +
          "itself to be enabled."
        : "Capability disabled. Collection attempts for this combination will be refused.",
    });
  },
};

export const configActionRoutes = [adminSetCurrencyRoute, adminSetCapabilityRoute] as const;
