/**
 * Platform configuration and oversight reads.
 *
 * Currency and capability, fee rules, provider integration state, API activity, the
 * audit trail, compliance events, customers and staff.
 *
 * TWO SEPARATE QUESTIONS ABOUT CURRENCY, AND THE CONSOLE MUST SHOW BOTH.
 *
 *   1. Is the currency ENABLED? (`currency_config.enabled`) — a platform decision.
 *   2. Has the provider CONFIRMED it can collect that currency by that method in
 *      that environment? (`provider_capabilities`) — an external fact.
 *
 * NGN is enabled; USD, EUR and GBP are represented and disabled.
 * `provider_capabilities` is seeded EMPTY on purpose, because seeding a row we cannot
 * evidence would be inventing provider behaviour. So the honest answer for every
 * currency today is "the platform has not confirmed a provider capability", and this
 * endpoint says exactly that rather than showing a toggle that implies otherwise.
 */
import { sql } from "drizzle-orm";
import { z } from "zod";
import { type RequestContext, ok, requireStaffActor } from "../../http/pipeline.js";
import type { RouteDefinition } from "../../http/router.js";
import { adminEnvironment, adminList, adminPage, fetchLimit, int, iso, money } from "../../admin/adminQuery.js";

// ---------------------------------------------------------------------------
// Currency and capability
// ---------------------------------------------------------------------------

export const adminListCurrenciesRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/admin/config/currencies",
  permission: null,
  staffPermission: "admin:config:read",
  async handler(context) {
    requireStaffActor(context);
    const environment = adminEnvironment(context);

    const data = await context.deps.db.withPlatformRead(async ({ tx }) => {
      const currencies = (
        await tx.execute(sql`
          SELECT currency, exponent, enabled, minimum_amount_minor, maximum_amount_minor,
                 notes, updated_at
            FROM collect.currency_config
           ORDER BY currency
        `)
      ) as unknown as { rows: Record<string, string | number | boolean | null>[] };

      const capabilities = (
        await tx.execute(sql`
          SELECT currency, count(*)::int AS total,
                 count(*) FILTER (WHERE enabled)::int AS enabled_count,
                 count(*) FILTER (WHERE confirmed_at IS NOT NULL)::int AS confirmed_count
            FROM collect.provider_capabilities
           WHERE environment = ${environment}::collect.environment
           GROUP BY currency
        `)
      ) as unknown as { rows: { currency: string; total: number; enabled_count: number; confirmed_count: number }[] };

      const usage = (
        await tx.execute(sql`
          SELECT currency, count(*)::bigint AS n
            FROM collect.transactions
           WHERE environment = ${environment}::collect.environment
           GROUP BY currency
        `)
      ) as unknown as { rows: { currency: string; n: string | number }[] };

      return { currencies: currencies.rows, capabilities: capabilities.rows, usage: usage.rows };
    });

    const capByCurrency = new Map(data.capabilities.map((row) => [row.currency, row]));
    const usageByCurrency = new Map(data.usage.map((row) => [row.currency, int(row.n)]));

    return ok({
      environment,
      currencies: data.currencies.map((row) => {
        const currency = row.currency as string;
        const cap = capByCurrency.get(currency);
        const confirmed = cap?.confirmed_count ?? 0;
        return {
          currency,
          exponent: row.exponent,
          enabled: row.enabled,
          minimumAmount: money(row.minimum_amount_minor as number | null, currency),
          maximumAmount: money(row.maximum_amount_minor as number | null, currency),
          notes: row.notes,
          updatedAt: iso(row.updated_at as string | null),
          providerCapabilities: {
            declared: cap?.total ?? 0,
            enabled: cap?.enabled_count ?? 0,
            confirmed,
          },
          /*
           * Whether enabling this currency would be SAFE, decided by the backend.
           *
           * The console must not offer a toggle just because a field exists. A currency
           * with no confirmed provider capability cannot honestly be enabled, and the
           * write endpoint refuses it — so the read endpoint says so up front rather
           * than letting an operator discover it from a 501.
           */
          enablement:
            row.enabled === true
              ? { canDisable: true, canEnable: false, reason: "Already enabled." }
              : confirmed > 0
                ? { canDisable: false, canEnable: true, reason: null }
                : {
                    canDisable: false,
                    canEnable: false,
                    reason:
                      "No confirmed provider capability exists for this currency. Enabling it " +
                      "would advertise a payment method the provider has not agreed to support.",
                    blocked: "FLW-METHODS",
                  },
          transactionCount: usageByCurrency.get(currency) ?? 0,
        };
      }),
    });
  },
};

export const adminListCapabilitiesRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/admin/config/capabilities",
  permission: null,
  staffPermission: "admin:config:read",
  async handler(context) {
    requireStaffActor(context);
    const environment = adminEnvironment(context);
    const { provider } = context.deps;

    const data = await context.deps.db.withPlatformRead(async ({ tx }) => {
      const rows = (
        await tx.execute(sql`
          SELECT c.id, c.provider, c.environment::text AS environment, c.currency,
                 c.payment_method_code, c.enabled, c.requires_provider_approval,
                 c.confirmed_at, c.confirmed_source, c.notes,
                 m.display_name AS method_name,
                 cc.enabled AS currency_enabled
            FROM collect.provider_capabilities c
            JOIN collect.payment_methods m ON m.code = c.payment_method_code
            JOIN collect.currency_config cc ON cc.currency = c.currency
           WHERE c.environment = ${environment}::collect.environment
           ORDER BY c.currency, c.payment_method_code
        `)
      ) as unknown as { rows: Record<string, string | number | boolean | null>[] };

      const methods = (
        await tx.execute(sql`
          SELECT code, display_name, description FROM collect.payment_methods ORDER BY code
        `)
      ) as unknown as { rows: Record<string, string | null>[] };

      return { rows: rows.rows, methods: methods.rows };
    });

    /*
     * The adapter's technical capabilities, which are a DIFFERENT thing from the
     * account's permitted ones. `BASE_CAPABILITIES` says what our code can call;
     * `provider_capabilities` says what Flutterwave has agreed this account may do.
     * Showing both side by side is the only way an operator can tell "we never built
     * it" from "they never approved it".
     */
    const adapterCapabilities = [...provider.capabilities()].sort();

    return ok({
      environment,
      paymentMethods: data.methods,
      adapter: {
        provider: "flutterwave",
        technicalCapabilities: adapterCapabilities,
        note:
          "What the adapter is able to call. Distinct from the capability rows below, which " +
          "record what the provider has confirmed this account may actually do.",
      },
      capabilities: data.rows.map((row) => ({
        provider: row.provider,
        environment: row.environment,
        currency: row.currency,
        paymentMethod: row.payment_method_code,
        paymentMethodName: row.method_name,
        enabled: row.enabled,
        currencyEnabled: row.currency_enabled,
        requiresProviderApproval: row.requires_provider_approval,
        confirmedAt: iso(row.confirmed_at as string | null),
        confirmedSource: row.confirmed_source,
        notes: row.notes,
        /*
         * A capability row is authoritative when present. An ABSENT row means
         * unconfirmed, which is refused in production and permitted in sandbox so
         * integration can proceed — the asymmetry is deliberate and is enforced in
         * `resolveCollectionCapability`, not here.
         */
        effective: row.enabled === true && row.currency_enabled === true,
      })),
      ...(data.rows.length === 0
        ? {
            blocked: "FLW-METHODS",
            detail:
              "No provider capabilities are recorded. The table is seeded empty on purpose: a " +
              "capability row asserts that Flutterwave supports a method for a currency in an " +
              "environment, and that has not been confirmed in writing for this account. " +
              "Production collection is refused for every unconfirmed combination.",
          }
        : {}),
    });
  },
};

// ---------------------------------------------------------------------------
// Fees
// ---------------------------------------------------------------------------

export const adminListFeeRulesRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/admin/fees/rules",
  permission: null,
  staffPermission: "admin:fees:read",
  async handler(context) {
    requireStaffActor(context);
    const environment = adminEnvironment(context);
    const merchantId = context.request.query.get("merchantId");

    const data = await context.deps.db.withPlatformRead(async ({ tx }) => {
      const conditions = [sql`f.environment = ${environment}::collect.environment`];
      if (merchantId) conditions.push(sql`b.public_id = ${merchantId}`);

      const rules = (
        await tx.execute(sql`
          SELECT f.public_id, f.currency, f.payment_method_code,
                 f.calculation::text AS calculation, f.percentage_bp, f.flat_minor,
                 f.cap_minor, f.floor_minor, f.bearer::text AS bearer,
                 f.effective_from, f.effective_to, f.created_by, f.created_at,
                 b.public_id AS business_public_id, b.legal_name
            FROM collect.fee_rules f
            LEFT JOIN collect.businesses b ON b.id = f.business_id
           WHERE ${sql.join(conditions, sql` AND `)}
           ORDER BY f.business_id NULLS FIRST, f.effective_from DESC
        `)
      ) as unknown as { rows: Record<string, string | number | null>[] };

      // What was actually charged, by fee type and provenance. The distinction between
      // provider_reported and platform_calculated is the whole point of the column.
      const charged = (
        await tx.execute(sql`
          SELECT tf.fee_type, tf.source::text AS source, tf.currency,
                 count(*)::bigint AS n, sum(tf.amount_minor)::bigint AS total
            FROM collect.transaction_fees tf
            JOIN collect.transactions t ON t.id = tf.transaction_id
           WHERE t.environment = ${environment}::collect.environment
           GROUP BY tf.fee_type, tf.source, tf.currency
           ORDER BY tf.fee_type
        `)
      ) as unknown as {
        rows: { fee_type: string; source: string; currency: string; n: string | number; total: string | number | null }[];
      };

      const unreconciled = (
        await tx.execute(sql`
          SELECT count(*)::bigint AS n
            FROM collect.transactions
           WHERE environment = ${environment}::collect.environment
             AND status = 'successful'
             AND provider_fee_minor IS NULL
        `)
      ) as unknown as { rows: { n: string | number }[] };

      return { rules: rules.rows, charged: charged.rows, unreconciled: int(unreconciled.rows[0]?.n) };
    });

    return ok({
      environment,
      rules: data.rules.map((row) => ({
        id: row.public_id,
        // A null merchant is the PLATFORM DEFAULT, not missing data.
        scope: row.business_public_id
          ? { kind: "merchant", merchant: { id: row.business_public_id, legalName: row.legal_name } }
          : { kind: "platform_default" },
        currency: row.currency,
        // A null method means the rule is method-agnostic. A method-specific rule wins
        // over it, then the newest — which is why `effective_from` is shown.
        paymentMethod: row.payment_method_code,
        calculation: row.calculation,
        /*
         * Basis points, as integers. 1% is 100. No float ever enters a fee
         * calculation, which is why this is reported as bp rather than as a
         * percentage the console would have to divide.
         */
        percentageBasisPoints: row.percentage_bp,
        flat: money(row.flat_minor as number | null, row.currency as string),
        cap: money(row.cap_minor as number | null, row.currency as string),
        floor: money(row.floor_minor as number | null, row.currency as string),
        bearer: row.bearer,
        effectiveFrom: iso(row.effective_from as string | null),
        effectiveTo: iso(row.effective_to as string | null),
        createdBy: row.created_by,
      })),
      charged: data.charged.map((row) => ({
        feeType: row.fee_type,
        source: row.source,
        count: int(row.n),
        total: money(row.total, row.currency),
      })),
      providerFeesUnreconciled: data.unreconciled,
      ...(data.unreconciled > 0
        ? {
            blocked: "FLW-LIMITS-FEES",
            detail:
              `${data.unreconciled} successful transaction(s) have no provider fee recorded. ` +
              "Provider fees are never computed or assumed — only what the provider reports is " +
              "posted — so net amounts for those transactions are incomplete until settlement.",
          }
        : {}),
    });
  },
};

// ---------------------------------------------------------------------------
// Provider integration
// ---------------------------------------------------------------------------

export const adminProviderHealthRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/admin/provider/health",
  permission: null,
  staffPermission: "admin:provider:read",
  async handler(context) {
    requireStaffActor(context);
    const environment = adminEnvironment(context);
    const { provider, db } = context.deps;

    const capabilities = [...provider.capabilities()].sort();
    const payout = provider.payoutAvailability();

    const data = await db.withPlatformRead(async ({ tx }) => {
      const errorsByReason = (
        await tx.execute(sql`
          SELECT failure_reason, count(*)::bigint AS n
            FROM collect.provider_webhook_events
           WHERE environment = ${environment}::collect.environment
             AND failure_reason IS NOT NULL
           GROUP BY failure_reason
           ORDER BY n DESC
           LIMIT 25
        `)
      ) as unknown as { rows: { failure_reason: string; n: string | number }[] };

      /*
       * `payment_attempts` carries its own `environment` and `business_id`, so it is
       * filtered directly rather than joined through `transactions`. It has no
       * `transaction_id` column at all — an attempt belongs to a PAYMENT, because an
       * attempt can be made before any transaction exists and can fail without ever
       * producing one.
       */
      const attemptErrors = (
        await tx.execute(sql`
          SELECT a.error_code, count(*)::bigint AS n, max(a.created_at) AS last_seen
            FROM collect.payment_attempts a
           WHERE a.environment = ${environment}::collect.environment
             AND a.error_code IS NOT NULL
           GROUP BY a.error_code
           ORDER BY n DESC
           LIMIT 25
        `)
      ) as unknown as { rows: { error_code: string; n: string | number; last_seen: string }[] };

      const latency = (
        await tx.execute(sql`
          SELECT avg(a.latency_ms)::int AS avg_ms, max(a.latency_ms) AS max_ms,
                 count(*)::bigint AS n
            FROM collect.payment_attempts a
           WHERE a.environment = ${environment}::collect.environment
             AND a.latency_ms IS NOT NULL
             AND a.created_at > now() - interval '24 hours'
        `)
      ) as unknown as { rows: { avg_ms: number | null; max_ms: number | null; n: string | number }[] };

      const accounts = (
        await tx.execute(sql`
          SELECT structure::text AS structure, status::text AS status, count(*)::bigint AS n
            FROM collect.provider_accounts
           WHERE environment = ${environment}::collect.environment
           GROUP BY structure, status
        `)
      ) as unknown as { rows: { structure: string; status: string; n: string | number }[] };

      return {
        errorsByReason: errorsByReason.rows,
        attemptErrors: attemptErrors.rows,
        latency: latency.rows[0] ?? null,
        accounts: accounts.rows,
      };
    });

    return ok({
      environment,
      provider: {
        name: "flutterwave",
        /*
         * "Configured" is derived from the adapter declaring capabilities. With no
         * credentials the registry returns an unconfigured provider that declares
         * none and refuses every call — so this is a real reading rather than a
         * hard-coded status light, and it cannot show green without a working adapter.
         */
        configured: capabilities.length > 0,
        technicalCapabilities: capabilities,
        payoutReady: payout.ready,
        payoutBlockedReason: payout.blockedReason ?? null,
      },
      inbound: {
        failuresByReason: data.errorsByReason.map((row) => ({
          reason: row.failure_reason,
          count: int(row.n),
        })),
      },
      attempts: {
        errorsByCode: data.attemptErrors.map((row) => ({
          code: row.error_code,
          count: int(row.n),
          lastSeenAt: iso(row.last_seen),
        })),
        last24h: data.latency
          ? {
              count: int(data.latency.n),
              averageMs: data.latency.avg_ms,
              maxMs: data.latency.max_ms,
            }
          : null,
      },
      merchantAccounts: data.accounts.map((row) => ({
        structure: row.structure,
        status: row.status,
        count: int(row.n),
      })),
      /*
       * The blockers that are structural rather than transient. Listed by name so an
       * operator can look each one up in EXTERNAL-DEPENDENCIES.md instead of
       * rediscovering it from a failing payment.
       */
      knownBlockers: [
        { id: "FLW-CRED", blocks: "Any live provider round-trip, including the verify that is the sole authority on amount." },
        { id: "FLW-METHODS", blocks: "Seeding provider_capabilities. Production collection is refused for unconfirmed combinations." },
        { id: "FLW-VA-SPLIT", blocks: "Attaching a subaccount split to a virtual-account inflow." },
        { id: "FLW-SETTLEMENT-APPROVAL", blocks: "Reading real settlements; sandbox has no settlement data." },
        { id: "FLW-EGRESS-IP", blocks: "All payouts. The calling IP must be whitelisted for transfers." },
        { id: "FLW-LIMITS-FEES", blocks: "Any provider-fee or net-amount figure being complete." },
        { id: "FLW-WEBHOOK-SIG", blocks: "Confirming the inbound signature scheme." },
      ],
    });
  },
};

// ---------------------------------------------------------------------------
// API activity
// ---------------------------------------------------------------------------

export const adminApiActivityRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/admin/api/activity",
  permission: null,
  staffPermission: "admin:api:read",
  async handler(context) {
    requireStaffActor(context);
    const environment = adminEnvironment(context);
    const merchantId = context.request.query.get("merchantId");

    const data = await context.deps.db.withPlatformRead(async ({ tx }) => {
      const conditions = [
        sql`l.environment = ${environment}::collect.environment`,
        sql`l.created_at > now() - interval '7 days'`,
      ];
      if (merchantId) conditions.push(sql`b.public_id = ${merchantId}`);
      const where = sql.join(conditions, sql` AND `);

      const byEndpoint = (
        await tx.execute(sql`
          SELECT l.method, l.path, count(*)::bigint AS n,
                 count(*) FILTER (WHERE l.status >= 400)::bigint AS errors,
                 avg(l.latency_ms)::int AS avg_ms
            FROM collect.api_logs l
            LEFT JOIN collect.businesses b ON b.id = l.business_id
           WHERE ${where}
           GROUP BY l.method, l.path
           ORDER BY n DESC
           LIMIT 50
        `)
      ) as unknown as { rows: Record<string, string | number | null>[] };

      const byMerchant = (
        await tx.execute(sql`
          SELECT b.public_id, b.legal_name, count(*)::bigint AS n,
                 count(*) FILTER (WHERE l.status >= 400)::bigint AS errors,
                 max(l.created_at) AS last_seen
            FROM collect.api_logs l
            JOIN collect.businesses b ON b.id = l.business_id
           WHERE ${where}
           GROUP BY b.public_id, b.legal_name
           ORDER BY n DESC
           LIMIT 50
        `)
      ) as unknown as { rows: Record<string, string | number | null>[] };

      /*
       * Authentication failures, separated out. A 401 spike on one path is a
       * different event from a general error rate — it is either a merchant with a
       * stale key or somebody guessing.
       */
      const authFailures = (
        await tx.execute(sql`
          SELECT l.path, l.error_code, count(*)::bigint AS n, max(l.created_at) AS last_seen
            FROM collect.api_logs l
            LEFT JOIN collect.businesses b ON b.id = l.business_id
           WHERE ${where} AND l.status IN (401, 403)
           GROUP BY l.path, l.error_code
           ORDER BY n DESC
           LIMIT 25
        `)
      ) as unknown as { rows: Record<string, string | number | null>[] };

      /*
       * Composed conditionally rather than with a `(${'$'}{param}::text IS NULL OR ...)`
       * guard. Binding a null and casting it produces a syntax error, and the idiom
       * also defeats index use even when it parses — so an optional filter is composed,
       * never neutralised.
       */
      const keyConditions = [sql`1 = 1`];
      if (merchantId) keyConditions.push(sql`b.public_id = ${merchantId}`);

      const keyUsage = (
        await tx.execute(sql`
          SELECT k.public_id, k.environment::text AS environment, k.key_type::text AS key_type,
                 k.last4, k.label, k.last_used_at, k.revoked_at, k.expires_at,
                 b.public_id AS business_public_id, b.legal_name
            FROM collect.api_keys k
            JOIN collect.businesses b ON b.id = k.business_id
           WHERE ${sql.join(keyConditions, sql` AND `)}
           ORDER BY k.last_used_at DESC NULLS LAST
           LIMIT 100
        `)
      ) as unknown as { rows: Record<string, string | number | null>[] };

      return {
        byEndpoint: byEndpoint.rows,
        byMerchant: byMerchant.rows,
        authFailures: authFailures.rows,
        keyUsage: keyUsage.rows,
      };
    });

    return ok({
      environment,
      window: "7d",
      byEndpoint: data.byEndpoint.map((row) => ({
        method: row.method,
        path: row.path,
        requests: int(row.n as number),
        errors: int(row.errors as number),
        averageLatencyMs: row.avg_ms,
      })),
      byMerchant: data.byMerchant.map((row) => ({
        merchant: { id: row.public_id, legalName: row.legal_name },
        requests: int(row.n as number),
        errors: int(row.errors as number),
        lastSeenAt: iso(row.last_seen as string | null),
      })),
      authenticationFailures: data.authFailures.map((row) => ({
        path: row.path,
        errorCode: row.error_code,
        count: int(row.n as number),
        lastSeenAt: iso(row.last_seen as string | null),
      })),
      // last4 and state only. The secret hash is unreadable by this database role.
      keys: data.keyUsage.map((row) => ({
        id: row.public_id,
        merchant: { id: row.business_public_id, legalName: row.legal_name },
        environment: row.environment,
        keyType: row.key_type,
        last4: row.last4,
        label: row.label,
        lastUsedAt: iso(row.last_used_at as string | null),
        expiresAt: iso(row.expires_at as string | null),
        revokedAt: iso(row.revoked_at as string | null),
        active: row.revoked_at === null,
      })),
    });
  },
};

// ---------------------------------------------------------------------------
// Audit trail
// ---------------------------------------------------------------------------

export const adminAuditQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(200).optional(),
    cursor: z.coerce.number().int().positive().optional(),
    environment: z.enum(["sandbox", "production"]).optional(),
    merchantId: z.string().trim().max(64).optional(),
    action: z.string().trim().max(64).optional(),
    actorType: z.enum(["business_user", "platform_staff", "api_key", "system"]).optional(),
    actorId: z.string().trim().max(128).optional(),
    targetType: z.string().trim().max(64).optional(),
    targetId: z.string().trim().max(128).optional(),
    after: z.string().datetime().optional(),
    before: z.string().datetime().optional(),
  })
  .strict();

export const adminListAuditRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/admin/audit",
  permission: null,
  staffPermission: "admin:audit:read",
  async handler(context) {
    requireStaffActor(context);
    const page = adminPage(context);
    const q = context.request.query;

    const rows = await context.deps.db.withPlatformRead(async ({ tx }) => {
      /*
       * NOT filtered by environment by default.
       *
       * `audit_logs.environment` is nullable on purpose: some privileged actions are
       * not environment-specific — a staff login, a currency being enabled — and a
       * strict equality filter would hide exactly those entries. That nullable case is
       * why migration 0004 needed a special policy branch for this table, and it is
       * the reason an audit screen that defaulted to one environment would be quietly
       * incomplete.
       */
      const conditions = [sql`1 = 1`];
      const environment = q.get("environment");
      if (environment) {
        conditions.push(
          sql`(a.environment IS NULL OR a.environment = ${environment}::collect.environment)`,
        );
      }
      const merchantId = q.get("merchantId");
      if (merchantId) conditions.push(sql`b.public_id = ${merchantId}`);
      const action = q.get("action");
      if (action) conditions.push(sql`a.action = ${action}`);
      const actorType = q.get("actorType");
      if (actorType) conditions.push(sql`a.actor_type = ${actorType}::collect.actor_type`);
      const actorId = q.get("actorId");
      if (actorId) conditions.push(sql`a.actor_id = ${actorId}`);
      const targetType = q.get("targetType");
      if (targetType) conditions.push(sql`a.target_type = ${targetType}`);
      const targetId = q.get("targetId");
      if (targetId) conditions.push(sql`a.target_id = ${targetId}`);
      const after = q.get("after");
      if (after) conditions.push(sql`a.created_at >= ${after}::timestamptz`);
      const before = q.get("before");
      if (before) conditions.push(sql`a.created_at <= ${before}::timestamptz`);
      if (page.before !== undefined) conditions.push(sql`a.id < ${page.before}`);

      const result = await tx.execute(sql`
        SELECT a.id AS cursor, a.created_at, a.action, a.actor_type::text AS actor_type,
               a.actor_id, a.actor_label, a.target_type, a.target_id,
               a.before, a.after, a.ip::text AS ip, a.user_agent, a.request_id,
               a.environment::text AS environment,
               b.public_id AS business_public_id, b.legal_name
          FROM collect.audit_logs a
          LEFT JOIN collect.businesses b ON b.id = a.business_id
         WHERE ${sql.join(conditions, sql` AND `)}
         ORDER BY a.id DESC
         LIMIT ${fetchLimit(page)}
      `);
      return (result as unknown as { rows: Record<string, unknown>[] }).rows;
    });

    return ok({
      ...adminList(
        rows.map((row) => ({
          cursor: row.cursor as number,
          at: iso(row.created_at as string),
          action: row.action,
          actor: {
            type: row.actor_type,
            id: row.actor_id,
            label: row.actor_label,
          },
          target: { type: row.target_type, id: row.target_id },
          merchant: row.business_public_id
            ? { id: row.business_public_id, legalName: row.legal_name }
            : null,
          environment: row.environment,
          // Already redacted at write time by `redactSecrets`, which replaces any
          // value under a sensitive key. Returned so an operator can see what changed.
          before: row.before,
          after: row.after,
          ip: row.ip,
          userAgent: row.user_agent,
          correlationId: row.request_id,
        })),
        page.limit,
      ),
      immutability:
        "UPDATE and DELETE on audit_logs are revoked from every application database role, so " +
        "this history cannot be altered by application code.",
    });
  },
};

// ---------------------------------------------------------------------------
// Compliance, customers, staff
// ---------------------------------------------------------------------------

export const adminListComplianceRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/admin/compliance/events",
  permission: null,
  staffPermission: "admin:compliance:read",
  async handler(context) {
    requireStaffActor(context);
    const page = adminPage(context);
    const environment = adminEnvironment(context);
    const unresolvedOnly = context.request.query.get("resolved") !== "true";

    const rows = await context.deps.db.withPlatformRead(async ({ tx }) => {
      const conditions = [sql`c.environment = ${environment}::collect.environment`];
      if (unresolvedOnly) conditions.push(sql`c.resolved_at IS NULL`);
      if (page.before !== undefined) conditions.push(sql`c.id < ${page.before}`);

      const result = await tx.execute(sql`
        SELECT c.id AS cursor, c.public_id, c.event_type, c.severity::text AS severity,
               c.details, c.resolved_at, c.resolved_by, c.resolution_note, c.created_at,
               b.public_id AS business_public_id, b.legal_name,
               t.public_id AS transaction_public_id
          FROM collect.compliance_events c
          LEFT JOIN collect.businesses b ON b.id = c.business_id
          LEFT JOIN collect.transactions t ON t.id = c.transaction_id
         WHERE ${sql.join(conditions, sql` AND `)}
         ORDER BY c.id DESC
         LIMIT ${fetchLimit(page)}
      `);
      return (result as unknown as { rows: Record<string, unknown>[] }).rows;
    });

    return ok({
      environment,
      ...adminList(
        rows.map((row) => ({
          cursor: row.cursor as number,
          id: row.public_id,
          eventType: row.event_type,
          severity: row.severity,
          details: row.details,
          resolvedAt: iso(row.resolved_at as string | null),
          resolvedBy: row.resolved_by,
          resolutionNote: row.resolution_note,
          createdAt: iso(row.created_at as string),
          merchant: row.business_public_id
            ? { id: row.business_public_id, legalName: row.legal_name }
            : null,
          transactionId: row.transaction_public_id,
        })),
        page.limit,
      ),
    });
  },
};

export const adminListCustomersRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/admin/customers",
  permission: null,
  staffPermission: "admin:customers:read",
  async handler(context) {
    requireStaffActor(context);
    const page = adminPage(context);
    const environment = adminEnvironment(context);
    const q = context.request.query;

    const rows = await context.deps.db.withPlatformRead(async ({ tx }) => {
      const conditions = [sql`c.environment = ${environment}::collect.environment`];
      const search = q.get("q")?.trim();
      if (search) {
        const like = `%${search.toLowerCase()}%`;
        conditions.push(sql`(lower(coalesce(c.email, '')) LIKE ${like}
          OR lower(coalesce(c.name, '')) LIKE ${like}
          OR coalesce(c.phone, '') LIKE ${like})`);
      }
      const merchantId = q.get("merchantId");
      if (merchantId) conditions.push(sql`b.public_id = ${merchantId}`);
      if (page.before !== undefined) conditions.push(sql`c.id < ${page.before}`);

      const result = await tx.execute(sql`
        SELECT c.id AS cursor, c.public_id, c.email, c.name, c.phone, c.created_at,
               b.public_id AS business_public_id, b.legal_name,
               (SELECT count(*) FROM collect.payments p WHERE p.customer_id = c.id)::bigint AS payment_count,
               (SELECT max(t.created_at) FROM collect.transactions t WHERE t.customer_id = c.id) AS last_transaction_at
          FROM collect.customers c
          JOIN collect.businesses b ON b.id = c.business_id
         WHERE ${sql.join(conditions, sql` AND `)}
         ORDER BY c.id DESC
         LIMIT ${fetchLimit(page)}
      `);
      return (result as unknown as { rows: Record<string, unknown>[] }).rows;
    });

    return ok({
      environment,
      ...adminList(
        rows.map((row) => ({
          cursor: row.cursor as number,
          id: row.public_id,
          /*
           * Email, name and phone are the ONLY personal data a customer row holds.
           * There is no address, no date of birth, no card data and no identity
           * number — those live encrypted on `business_directors` and are never on a
           * customer. `meta`, which a merchant may fill with anything, is deliberately
           * not returned: it is the merchant's own field and staff have no stated need
           * for it.
           */
          email: row.email,
          name: row.name,
          phone: row.phone,
          merchant: { id: row.business_public_id, legalName: row.legal_name },
          paymentCount: int(row.payment_count as number),
          lastTransactionAt: iso(row.last_transaction_at as string | null),
          createdAt: iso(row.created_at as string),
        })),
        page.limit,
      ),
      note:
        "A customer here is whatever the merchant told us (COLLECT-CUSTOMER-SEMANTICS). No " +
        "identity resolution is performed and no link to a consumer PulsePay account is implied.",
    });
  },
};

export const adminListStaffRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/admin/staff",
  permission: null,
  staffPermission: "admin:staff:read",
  async handler(context) {
    requireStaffActor(context);

    const rows = await context.deps.db.withPlatformRead(async ({ tx }) => {
      const result = await tx.execute(sql`
        SELECT public_id, email, full_name, role::text AS role, status::text AS status,
               mfa_enrolled_at, last_login_at, failed_login_count, locked_until,
               disabled_at, disabled_reason, created_by, created_at
          FROM collect.platform_staff
         ORDER BY id ASC
      `);
      return (result as unknown as { rows: Record<string, unknown>[] }).rows;
    });

    return ok({
      staff: rows.map((row) => ({
        id: row.public_id,
        email: row.email,
        fullName: row.full_name,
        role: row.role,
        status: row.status,
        /*
         * Enrolment as a boolean derived from a timestamp. The secret itself and the
         * password hash are revoked from this database role, so this endpoint could
         * not return them even by mistake.
         */
        mfaEnrolled: row.mfa_enrolled_at !== null,
        lastLoginAt: iso(row.last_login_at as string | null),
        failedLoginCount: int(row.failed_login_count as number),
        lockedUntil: iso(row.locked_until as string | null),
        disabledAt: iso(row.disabled_at as string | null),
        disabledReason: row.disabled_reason,
        createdBy: row.created_by,
        createdAt: iso(row.created_at as string),
      })),
    });
  },
};
