/**
 * Merchant management and investigation.
 *
 * The list answers "which merchant is this?" and the detail answers "what is the
 * complete operational state of this merchant?" — the second being the question that
 * otherwise gets answered by someone opening psql against production, which is the
 * practice this console exists to remove.
 *
 * WHAT IS DELIBERATELY NOT RETURNED
 *
 * No password hash, no API key secret hash, no webhook signing secret, no encrypted
 * BVN or NIN. Not because the handlers avoid selecting them, but because the
 * `collect_platform` role these queries run under has those columns revoked at the
 * column level — so a future edit that writes `SELECT *` gets a privilege error
 * rather than a disclosure. Identity numbers appear only as `last4` plus a verified
 * timestamp, which is what a compliance reviewer actually needs.
 */
import { sql } from "drizzle-orm";
import { z } from "zod";
import { errors } from "../../http/errors.js";
import { type RequestContext, ok, requireStaffActor } from "../../http/pipeline.js";
import type { RouteDefinition } from "../../http/router.js";
import {
  adminEnvironment,
  adminList,
  adminPage,
  fetchLimit,
  int,
  iso,
  money,
} from "../../admin/adminQuery.js";

export const adminMerchantListQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(200).optional(),
    cursor: z.coerce.number().int().positive().optional(),
    environment: z.enum(["sandbox", "production"]).optional(),
    /** Free text: matched against legal name, trading name, public id and RC number. */
    q: z.string().trim().max(200).optional(),
    onboardingState: z
      .enum([
        "draft",
        "pending_verification",
        "under_review",
        "more_info_required",
        "approved",
        "rejected",
        "suspended",
      ])
      .optional(),
    riskTier: z.enum(["low", "standard", "elevated", "high"]).optional(),
    liveEnabled: z.enum(["true", "false"]).optional(),
    createdAfter: z.string().datetime().optional(),
    createdBefore: z.string().datetime().optional(),
  })
  .strict();

interface MerchantRow {
  cursor: number;
  public_id: string;
  legal_name: string;
  trading_name: string | null;
  rc_number: string | null;
  business_type: string | null;
  industry: string | null;
  country: string | null;
  support_email: string;
  onboarding_state: string;
  risk_tier: string;
  live_enabled: boolean;
  suspended_reason: string | null;
  approved_at: string | null;
  created_at: string;
  user_count: string | number;
  transaction_count: string | number;
}

export const adminListMerchantsRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/admin/merchants",
  permission: null,
  staffPermission: "admin:merchants:read",
  async handler(context) {
    requireStaffActor(context);
    const page = adminPage(context);
    const environment = adminEnvironment(context);
    const query = context.request.query;

    const search = query.get("q")?.trim();
    const onboardingState = query.get("onboardingState");
    const riskTier = query.get("riskTier");
    const liveEnabled = query.get("liveEnabled");
    const createdAfter = query.get("createdAfter");
    const createdBefore = query.get("createdBefore");

    const rows = await context.deps.db.withPlatformRead(async ({ tx }) => {
      /*
       * Filters are composed as parameterised fragments. Every value is bound, never
       * interpolated — this endpoint takes free text from an operator's search box and
       * puts it next to a WHERE clause, which is the textbook injection surface.
       *
       * `q` matches on several columns because an operator investigating a complaint
       * has whichever identifier the complaint mentioned: a business name from an
       * email, a public id from a support ticket, an RC number from a document.
       */
      const conditions = [sql`1 = 1`];
      if (search) {
        const like = `%${search.toLowerCase()}%`;
        conditions.push(sql`(
          lower(b.legal_name) LIKE ${like}
          OR lower(coalesce(b.trading_name, '')) LIKE ${like}
          OR lower(b.public_id) LIKE ${like}
          OR lower(coalesce(b.rc_number, '')) LIKE ${like}
          OR lower(b.support_email) LIKE ${like}
          OR EXISTS (
            SELECT 1 FROM collect.business_users u
             WHERE u.business_id = b.id AND lower(u.email) LIKE ${like}
          )
        )`);
      }
      if (onboardingState) {
        conditions.push(sql`b.onboarding_state = ${onboardingState}::collect.onboarding_state`);
      }
      if (riskTier) conditions.push(sql`b.risk_tier = ${riskTier}::collect.risk_tier`);
      if (liveEnabled === "true") conditions.push(sql`b.live_enabled = true`);
      if (liveEnabled === "false") conditions.push(sql`b.live_enabled = false`);
      if (createdAfter) conditions.push(sql`b.created_at >= ${createdAfter}::timestamptz`);
      if (createdBefore) conditions.push(sql`b.created_at <= ${createdBefore}::timestamptz`);
      if (page.before !== undefined) conditions.push(sql`b.id < ${page.before}`);

      const where = sql.join(conditions, sql` AND `);

      const result = await tx.execute(sql`
        SELECT b.id AS cursor, b.public_id, b.legal_name, b.trading_name, b.rc_number,
               b.business_type::text AS business_type, b.industry, b.country,
               b.support_email, b.onboarding_state::text AS onboarding_state,
               b.risk_tier::text AS risk_tier, b.live_enabled, b.suspended_reason,
               b.approved_at, b.created_at,
               (SELECT count(*) FROM collect.business_users u
                 WHERE u.business_id = b.id AND u.status <> 'disabled')::bigint AS user_count,
               (SELECT count(*) FROM collect.transactions t
                 WHERE t.business_id = b.id
                   AND t.environment = ${environment}::collect.environment)::bigint AS transaction_count
          FROM collect.businesses b
         WHERE ${where}
         ORDER BY b.id DESC
         LIMIT ${fetchLimit(page)}
      `);
      return (result as unknown as { rows: MerchantRow[] }).rows;
    });

    return ok({
      environment,
      ...adminList(
        rows.map((row) => ({
          cursor: row.cursor,
          id: row.public_id,
          legalName: row.legal_name,
          tradingName: row.trading_name,
          rcNumber: row.rc_number,
          businessType: row.business_type,
          industry: row.industry,
          country: row.country,
          supportEmail: row.support_email,
          onboardingState: row.onboarding_state,
          riskTier: row.risk_tier,
          liveEnabled: row.live_enabled,
          suspendedReason: row.suspended_reason,
          approvedAt: iso(row.approved_at),
          createdAt: iso(row.created_at),
          activeUsers: int(row.user_count),
          transactionCount: int(row.transaction_count),
        })),
        page.limit,
      ),
    });
  },
};

/** Resolve a public merchant id to its internal one, or 404. */
async function resolveMerchant(
  context: RequestContext,
  publicId: string,
): Promise<{ readonly id: number }> {
  const rows = await context.deps.db.withPlatformRead(async ({ tx }) => {
    const result = await tx.execute(sql`
      SELECT id FROM collect.businesses WHERE public_id = ${publicId} LIMIT 1
    `);
    return (result as unknown as { rows: { id: number }[] }).rows;
  });
  const row = rows[0];
  if (!row) throw errors.notFound("Merchant");
  return { id: row.id };
}

export const adminGetMerchantRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/admin/merchants/:merchantId",
  permission: null,
  staffPermission: "admin:merchants:read",
  async handler(context) {
    requireStaffActor(context);
    const environment = adminEnvironment(context);
    const merchantId = context.params.merchantId;
    if (!merchantId) throw errors.validation("A merchant id is required.");

    const { id } = await resolveMerchant(context, merchantId);

    const detail = await context.deps.db.withPlatformRead(async ({ tx }) => {
      const business = (
        await tx.execute(sql`
          SELECT public_id, legal_name, trading_name, rc_number, tin,
                 business_type::text AS business_type, industry, website, country,
                 support_email, support_phone, onboarding_state::text AS onboarding_state,
                 risk_tier::text AS risk_tier, live_enabled, suspended_reason,
                 approved_at, approved_by, created_at, updated_at
            FROM collect.businesses WHERE id = ${id}
        `)
      ) as unknown as { rows: Record<string, unknown>[] };

      // Team. `password_hash` and the MFA columns are unreadable by this role, so
      // enrolment is reported as a boolean derived from a timestamp we CAN read.
      const users = (
        await tx.execute(sql`
          SELECT public_id, email, full_name, role::text AS role, status::text AS status,
                 email_verified_at, mfa_enrolled_at, last_login_at, created_at
            FROM collect.business_users
           WHERE business_id = ${id}
           ORDER BY id ASC
        `)
      ) as unknown as { rows: Record<string, unknown>[] };

      // KYB: directors and documents. Identity numbers as last4 only.
      const directors = (
        await tx.execute(sql`
          SELECT public_id, first_name, last_name, bvn_last4, bvn_verified_at,
                 nin_last4, nin_verified_at, is_pep, shareholding_bp, is_active
            FROM collect.business_directors
           WHERE business_id = ${id}
           ORDER BY id ASC
        `)
      ) as unknown as { rows: Record<string, unknown>[] };

      const documents = (
        await tx.execute(sql`
          SELECT public_id, document_type::text AS document_type,
                 review_status::text AS review_status, rejection_reason,
                 document_issued_on, reviewed_at, created_at, byte_size, mime_type
            FROM collect.business_documents
           WHERE business_id = ${id}
           ORDER BY id ASC
        `)
      ) as unknown as { rows: Record<string, unknown>[] };

      /*
       * Money. Balances are DERIVED from the ledger, exactly as the merchant's own
       * `/v1/balance` derives them — there is no stored balance column anywhere in
       * this schema, and an admin console that invented one would be reporting a
       * different number from the merchant's own dashboard.
       */
      const balances = (
        await tx.execute(sql`
          SELECT e.currency,
                 sum(CASE WHEN e.direction = 'credit' THEN e.amount_minor ELSE 0 END)
                 - sum(CASE WHEN e.direction = 'debit' THEN e.amount_minor ELSE 0 END) AS balance
            FROM collect.ledger_entries e
            JOIN collect.ledger_accounts a ON a.id = e.ledger_account_id
           WHERE e.business_id = ${id}
             AND e.environment = ${environment}::collect.environment
             AND a.code = 'merchant_payable'
           GROUP BY e.currency
        `)
      ) as unknown as { rows: { currency: string; balance: string | number }[] };

      const volume = (
        await tx.execute(sql`
          SELECT currency, status::text AS status, count(*)::bigint AS n,
                 sum(gross_amount_minor)::bigint AS gross,
                 sum(net_amount_minor)::bigint AS net
            FROM collect.transactions
           WHERE business_id = ${id} AND environment = ${environment}::collect.environment
           GROUP BY currency, status
        `)
      ) as unknown as {
        rows: {
          currency: string;
          status: string;
          n: string | number;
          gross: string | number | null;
          net: string | number | null;
        }[];
      };

      const settlement = (
        await tx.execute(sql`
          SELECT settlement_status::text AS status, currency, count(*)::bigint AS n,
                 sum(net_amount_minor)::bigint AS total
            FROM collect.transactions
           WHERE business_id = ${id} AND environment = ${environment}::collect.environment
           GROUP BY settlement_status, currency
        `)
      ) as unknown as {
        rows: { status: string; currency: string; n: string | number; total: string | number | null }[];
      };

      // Provider relationship. `capability_snapshot` records what the provider was
      // believed to support when the account was linked, which is how an operator
      // tells "we never had this capability" from "it was withdrawn".
      const providerAccounts = (
        await tx.execute(sql`
          SELECT environment::text AS environment, provider, structure::text AS structure,
                 provider_account_ref, provider_nuban, provider_bank_name, currency,
                 split_calculation::text AS split_calculation, split_value_bp, split_flat_minor,
                 settlement_destination::text AS settlement_destination,
                 settlement_bank_code, settlement_account_last4, settlement_account_name,
                 status::text AS status, status_reason, capability_snapshot, linked_at
            FROM collect.provider_accounts
           WHERE business_id = ${id}
           ORDER BY id ASC
        `)
      ) as unknown as { rows: Record<string, unknown>[] };

      const virtualAccounts = (
        await tx.execute(sql`
          SELECT public_id, kind::text AS kind, account_number, account_name, bank_name,
                 currency, expected_amount_minor, usage_count, usage_limit,
                 status::text AS status, expires_at, created_at
            FROM collect.virtual_accounts
           WHERE business_id = ${id} AND environment = ${environment}::collect.environment
           ORDER BY id DESC
           LIMIT 25
        `)
      ) as unknown as { rows: Record<string, unknown>[] };

      // API keys: last4 only. `secret_hash` is revoked from this role.
      const apiKeys = (
        await tx.execute(sql`
          SELECT public_id, environment::text AS environment, key_type::text AS key_type,
                 last4, scopes, label, last_used_at, expires_at, revoked_at, revoked_reason,
                 created_at
            FROM collect.api_keys
           WHERE business_id = ${id}
           ORDER BY id DESC
        `)
      ) as unknown as { rows: Record<string, unknown>[] };

      // Webhook endpoints: URL and secret_last4. `signing_secret_enc` is revoked.
      const webhookEndpoints = (
        await tx.execute(sql`
          SELECT public_id, environment::text AS environment, url, secret_last4,
                 enabled_events, is_active, consecutive_failures, disabled_at,
                 disabled_reason, created_at
            FROM collect.webhook_endpoints
           WHERE business_id = ${id}
           ORDER BY id DESC
        `)
      ) as unknown as { rows: Record<string, unknown>[] };

      const feeRules = (
        await tx.execute(sql`
          SELECT public_id, environment::text AS environment, currency, payment_method_code,
                 calculation::text AS calculation, percentage_bp, flat_minor, cap_minor,
                 floor_minor, bearer::text AS bearer, effective_from, effective_to
            FROM collect.fee_rules
           WHERE business_id = ${id}
           ORDER BY effective_from DESC
        `)
      ) as unknown as { rows: Record<string, unknown>[] };

      const openExceptions = (
        await tx.execute(sql`
          SELECT kind::text AS kind, count(*)::bigint AS n
            FROM collect.payment_discrepancies
           WHERE business_id = ${id}
             AND environment = ${environment}::collect.environment
             AND state = 'open'
           GROUP BY kind
        `)
      ) as unknown as { rows: { kind: string; n: string | number }[] };

      const compliance = (
        await tx.execute(sql`
          SELECT public_id, event_type, severity::text AS severity, details,
                 resolved_at, resolution_note, created_at
            FROM collect.compliance_events
           WHERE business_id = ${id}
             AND environment = ${environment}::collect.environment
           ORDER BY id DESC
           LIMIT 25
        `)
      ) as unknown as { rows: Record<string, unknown>[] };

      const audit = (
        await tx.execute(sql`
          SELECT created_at, action, actor_type::text AS actor_type, actor_label,
                 target_type, target_id
            FROM collect.audit_logs
           WHERE business_id = ${id}
           ORDER BY id DESC
           LIMIT 50
        `)
      ) as unknown as { rows: Record<string, unknown>[] };

      return {
        business: business.rows[0] ?? null,
        users: users.rows,
        directors: directors.rows,
        documents: documents.rows,
        balances: balances.rows,
        volume: volume.rows,
        settlement: settlement.rows,
        providerAccounts: providerAccounts.rows,
        virtualAccounts: virtualAccounts.rows,
        apiKeys: apiKeys.rows,
        webhookEndpoints: webhookEndpoints.rows,
        feeRules: feeRules.rows,
        openExceptions: openExceptions.rows,
        compliance: compliance.rows,
        audit: audit.rows,
      };
    });

    if (!detail.business) throw errors.notFound("Merchant");
    const b = detail.business as Record<string, string | boolean | null>;

    return ok({
      environment,
      merchant: {
        id: b.public_id,
        legalName: b.legal_name,
        tradingName: b.trading_name,
        rcNumber: b.rc_number,
        tin: b.tin,
        businessType: b.business_type,
        industry: b.industry,
        website: b.website,
        country: b.country,
        supportEmail: b.support_email,
        supportPhone: b.support_phone,
        onboardingState: b.onboarding_state,
        riskTier: b.risk_tier,
        liveEnabled: b.live_enabled,
        suspendedReason: b.suspended_reason,
        approvedAt: iso(b.approved_at as string | null),
        approvedBy: b.approved_by,
        createdAt: iso(b.created_at as string | null),
        updatedAt: iso(b.updated_at as string | null),
      },
      users: detail.users.map((u) => ({
        id: u.public_id,
        email: u.email,
        fullName: u.full_name,
        role: u.role,
        status: u.status,
        emailVerified: u.email_verified_at !== null,
        mfaEnrolled: u.mfa_enrolled_at !== null,
        lastLoginAt: iso(u.last_login_at as string | null),
        createdAt: iso(u.created_at as string | null),
      })),
      verification: {
        directors: detail.directors.map((d) => ({
          id: d.public_id,
          firstName: d.first_name,
          lastName: d.last_name,
          // last4 only, deliberately. The full number is encrypted and this role
          // cannot read the column at all.
          bvnLast4: d.bvn_last4,
          bvnVerified: d.bvn_verified_at !== null,
          ninLast4: d.nin_last4,
          ninVerified: d.nin_verified_at !== null,
          // Three-valued on purpose: null means "not declared", which is different
          // from "declared not a PEP".
          isPep: d.is_pep,
          shareholdingBasisPoints: d.shareholding_bp,
          isActive: d.is_active,
        })),
        documents: detail.documents.map((d) => ({
          id: d.public_id,
          documentType: d.document_type,
          reviewStatus: d.review_status,
          rejectionReason: d.rejection_reason,
          issuedOn: d.document_issued_on,
          reviewedAt: iso(d.reviewed_at as string | null),
          uploadedAt: iso(d.created_at as string | null),
          byteSize: int(d.byte_size as number),
          mimeType: d.mime_type,
        })),
      },
      money: {
        balances: detail.balances.map((row) => money(row.balance, row.currency)),
        volumeByStatus: detail.volume.map((row) => ({
          status: row.status,
          count: int(row.n),
          gross: money(row.gross, row.currency),
          net: money(row.net, row.currency),
        })),
        settlementByStatus: detail.settlement.map((row) => ({
          status: row.status,
          count: int(row.n),
          amount: money(row.total, row.currency),
        })),
      },
      provider: {
        accounts: detail.providerAccounts,
        virtualAccounts: detail.virtualAccounts,
      },
      api: {
        // Never a secret, only its last four characters and its state.
        keys: detail.apiKeys.map((k) => ({
          id: k.public_id,
          environment: k.environment,
          keyType: k.key_type,
          last4: k.last4,
          scopes: k.scopes,
          label: k.label,
          lastUsedAt: iso(k.last_used_at as string | null),
          expiresAt: iso(k.expires_at as string | null),
          revokedAt: iso(k.revoked_at as string | null),
          revokedReason: k.revoked_reason,
          createdAt: iso(k.created_at as string | null),
        })),
      },
      webhooks: {
        endpoints: detail.webhookEndpoints.map((e) => ({
          id: e.public_id,
          environment: e.environment,
          url: e.url,
          // The signing secret is never returned. Its last four characters exist so
          // an operator can confirm which secret a merchant is using without
          // learning it.
          secretLast4: e.secret_last4,
          enabledEvents: e.enabled_events,
          isActive: e.is_active,
          consecutiveFailures: int(e.consecutive_failures as number),
          disabledAt: iso(e.disabled_at as string | null),
          disabledReason: e.disabled_reason,
          createdAt: iso(e.created_at as string | null),
        })),
      },
      fees: { rules: detail.feeRules },
      risk: {
        openExceptionsByKind: Object.fromEntries(
          detail.openExceptions.map((row) => [row.kind, int(row.n)]),
        ),
        complianceEvents: detail.compliance,
      },
      audit: detail.audit.map((a) => ({
        at: iso(a.created_at as string | null),
        action: a.action,
        actorType: a.actor_type,
        actorLabel: a.actor_label,
        targetType: a.target_type,
        targetId: a.target_id,
      })),
    });
  },
};
