/**
 * The admin overview.
 *
 * EVERY FIGURE HERE IS A QUERY. There is no constant, no placeholder and no
 * "example" number in this file. Where the backend cannot answer a question yet, the
 * response says so in a named `blocked` field rather than returning a zero — because
 * a zero is an answer, and "0 settlements" reads as "settlement is working and there
 * is nothing to settle" rather than "settlement has never run".
 *
 * MONEY IS GROUPED BY CURRENCY, NEVER SUMMED ACROSS IT.
 *
 * Four currencies exist in `currency_config` and three are disabled today, but a
 * total that added NGN to USD would be meaningless the moment one is enabled — and
 * it would look plausible, which is worse. Every monetary figure below is an array of
 * per-currency amounts.
 *
 * READS RUN UNDER `withPlatformRead`, the SELECT-only database role. A dashboard has
 * no business holding write authority over every merchant in the system, and this way
 * it structurally does not.
 */
import { sql } from "drizzle-orm";
import { type RequestContext, ok, requireStaffActor } from "../../http/pipeline.js";
import type { RouteDefinition } from "../../http/router.js";
import { adminEnvironment, int, money } from "../../admin/adminQuery.js";

interface CountRow {
  bucket: string;
  n: string | number;
}

interface CurrencySumRow {
  currency: string;
  n: string | number;
  total: string | number | null;
}

export const adminDashboardRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/admin/dashboard",
  permission: null,
  staffPermission: "admin:dashboard:read",
  async handler(context) {
    // Narrowed for the audit trail's benefit and to prove the route is wired: an
    // admin handler reached without a staff actor is a missing declaration.
    requireStaffActor(context);

    const environment = adminEnvironment(context);
    const { db, provider } = context.deps;

    const data = await db.withPlatformRead(async ({ tx }) => {
      /*
       * Merchants, bucketed by onboarding state.
       *
       * `businesses` has no environment column — a company is the same company in
       * sandbox and production — so this figure is deliberately not filtered by it.
       */
      const merchantRows = (
        await tx.execute(sql`
          SELECT onboarding_state::text AS bucket, count(*)::bigint AS n
            FROM collect.businesses
           GROUP BY onboarding_state
        `)
      ) as unknown as { rows: CountRow[] };

      const liveEnabled = (
        await tx.execute(sql`
          SELECT count(*)::bigint AS n FROM collect.businesses WHERE live_enabled = true
        `)
      ) as unknown as { rows: { n: string | number }[] };

      /*
       * Transactions by status, with per-currency volume.
       *
       * `gross_amount_minor` is the authoritative figure — the amount the provider
       * confirmed — not the payment's face amount, which is only what the merchant
       * asked for.
       */
      const transactionRows = (
        await tx.execute(sql`
          SELECT status::text AS bucket, currency, count(*)::bigint AS n,
                 sum(gross_amount_minor)::bigint AS total
            FROM collect.transactions
           WHERE environment = ${environment}::collect.environment
           GROUP BY status, currency
        `)
      ) as unknown as { rows: (CountRow & CurrencySumRow)[] };

      /*
       * Settlement. Grouped by our NORMALISED status rather than the provider's
       * verbatim one, because an unrecognised provider status must not silently
       * vanish from a count — it lands in whichever bucket we mapped it to and stays
       * visible.
       */
      const settlementRows = (
        await tx.execute(sql`
          SELECT status::text AS bucket, currency, count(*)::bigint AS n,
                 sum(net_amount_minor)::bigint AS total
            FROM collect.settlements
           WHERE environment = ${environment}::collect.environment
           GROUP BY status, currency
        `)
      ) as unknown as { rows: (CountRow & CurrencySumRow)[] };

      /*
       * Transactions credited but not yet settled — the platform's outstanding
       * obligation to its merchants. This is the number that matters most
       * operationally and it is derived, not stored.
       */
      const awaitingSettlement = (
        await tx.execute(sql`
          SELECT currency, count(*)::bigint AS n, sum(net_amount_minor)::bigint AS total
            FROM collect.transactions
           WHERE environment = ${environment}::collect.environment
             AND settlement_status = 'awaiting_settlement'
           GROUP BY currency
        `)
      ) as unknown as { rows: CurrencySumRow[] };

      /*
       * Inbound provider webhooks by processing outcome. The engine writes a free-text
       * status per delivery — credited, held, unattributed, verification_failed and so
       * on — and each is an operationally distinct state, so they are reported as
       * they are rather than collapsed into ok/failed.
       */
      const inboundRows = (
        await tx.execute(sql`
          SELECT status AS bucket, count(*)::bigint AS n
            FROM collect.provider_webhook_events
           WHERE environment = ${environment}::collect.environment
           GROUP BY status
        `)
      ) as unknown as { rows: CountRow[] };

      const unverifiedSignatures = (
        await tx.execute(sql`
          SELECT count(*)::bigint AS n
            FROM collect.provider_webhook_events
           WHERE environment = ${environment}::collect.environment
             AND signature_verified = false
        `)
      ) as unknown as { rows: { n: string | number }[] };

      // Outbound deliveries to merchants, by status. `exhausted` is the one that
      // needs a human: we have stopped trying and the merchant never heard.
      const outboundRows = (
        await tx.execute(sql`
          SELECT d.status::text AS bucket, count(*)::bigint AS n
            FROM collect.webhook_deliveries d
           WHERE d.environment = ${environment}::collect.environment
           GROUP BY d.status
        `)
      ) as unknown as { rows: CountRow[] };

      const disabledEndpoints = (
        await tx.execute(sql`
          SELECT count(*)::bigint AS n
            FROM collect.webhook_endpoints
           WHERE environment = ${environment}::collect.environment
             AND disabled_at IS NOT NULL
        `)
      ) as unknown as { rows: { n: string | number }[] };

      // Open exception queues. Three separate numbers because they are three
      // separate kinds of problem with three different resolutions.
      const discrepancyRows = (
        await tx.execute(sql`
          SELECT kind::text AS bucket, count(*)::bigint AS n
            FROM collect.payment_discrepancies
           WHERE environment = ${environment}::collect.environment
             AND state = 'open'
           GROUP BY kind
        `)
      ) as unknown as { rows: CountRow[] };

      const unattributedRow = (
        await tx.execute(sql`
          SELECT count(*)::bigint AS n, currency, sum(amount_minor)::bigint AS total
            FROM collect.unattributed_inflows
           WHERE environment = ${environment}::collect.environment
             AND state = 'open'
           GROUP BY currency
        `)
      ) as unknown as { rows: CurrencySumRow[] };

      const complianceRow = (
        await tx.execute(sql`
          SELECT severity::text AS bucket, count(*)::bigint AS n
            FROM collect.compliance_events
           WHERE environment = ${environment}::collect.environment
             AND resolved_at IS NULL
           GROUP BY severity
        `)
      ) as unknown as { rows: CountRow[] };

      // The most recent reconciliation run, so the console can say when the platform
      // last checked itself against the provider — and show nothing rather than a
      // reassuring blank if it never has.
      const lastRun = (
        await tx.execute(sql`
          SELECT public_id, status, started_at, finished_at, provider_count, local_count,
                 missing_count, duplicate_count, reversed_count, amount_mismatch_count,
                 amount_delta_minor, currency
            FROM collect.reconciliation_runs
           WHERE environment = ${environment}::collect.environment
           ORDER BY id DESC
           LIMIT 1
        `)
      ) as unknown as {
        rows: {
          public_id: string;
          status: string;
          started_at: string;
          finished_at: string | null;
          provider_count: number;
          local_count: number;
          missing_count: number;
          duplicate_count: number;
          reversed_count: number;
          amount_mismatch_count: number;
          amount_delta_minor: string | number | null;
          currency: string | null;
        }[];
      };

      /*
       * API errors over the last 24 hours, by status class. Read from `api_logs`,
       * which is the access log — distinct from `audit_logs`, which records
       * privileged actions. Conflating them is a common mistake and makes both
       * useless.
       */
      const apiErrorRows = (
        await tx.execute(sql`
          SELECT (status / 100)::text || 'xx' AS bucket, count(*)::bigint AS n
            FROM collect.api_logs
           WHERE environment = ${environment}::collect.environment
             AND created_at > now() - interval '24 hours'
           GROUP BY status / 100
        `)
      ) as unknown as { rows: CountRow[] };

      const recentActivity = (
        await tx.execute(sql`
          SELECT a.created_at, a.action, a.actor_type::text AS actor_type, a.actor_label,
                 a.target_type, a.target_id, b.public_id AS business_public_id, b.legal_name
            FROM collect.audit_logs a
            LEFT JOIN collect.businesses b ON b.id = a.business_id
           ORDER BY a.id DESC
           LIMIT 20
        `)
      ) as unknown as {
        rows: {
          created_at: string;
          action: string;
          actor_type: string;
          actor_label: string | null;
          target_type: string | null;
          target_id: string | null;
          business_public_id: string | null;
          legal_name: string | null;
        }[];
      };

      return {
        merchants: merchantRows.rows,
        liveEnabled: int(liveEnabled.rows[0]?.n),
        transactions: transactionRows.rows,
        settlements: settlementRows.rows,
        awaitingSettlement: awaitingSettlement.rows,
        inbound: inboundRows.rows,
        unverifiedSignatures: int(unverifiedSignatures.rows[0]?.n),
        outbound: outboundRows.rows,
        disabledEndpoints: int(disabledEndpoints.rows[0]?.n),
        discrepancies: discrepancyRows.rows,
        unattributed: unattributedRow.rows,
        compliance: complianceRow.rows,
        lastRun: lastRun.rows[0] ?? null,
        apiErrors: apiErrorRows.rows,
        recentActivity: recentActivity.rows,
      };
    });

    const bucketMap = (rows: readonly CountRow[]): Record<string, number> =>
      Object.fromEntries(rows.map((row) => [row.bucket, int(row.n)]));

    const merchantsByState = bucketMap(data.merchants);
    const transactionsByStatus: Record<string, number> = {};
    const volumeByCurrency = new Map<string, number>();
    for (const row of data.transactions) {
      transactionsByStatus[row.bucket] = (transactionsByStatus[row.bucket] ?? 0) + int(row.n);
      // Volume counts SUCCESSFUL money only. Including failed attempts would inflate
      // it by exactly the amount that never arrived.
      if (row.bucket === "successful") {
        volumeByCurrency.set(
          row.currency,
          (volumeByCurrency.get(row.currency) ?? 0) + int(row.total),
        );
      }
    }

    const settlementsByStatus = bucketMap(data.settlements);
    const settledByCurrency = new Map<string, number>();
    for (const row of data.settlements) {
      if (row.bucket === "settled") {
        settledByCurrency.set(
          row.currency,
          (settledByCurrency.get(row.currency) ?? 0) + int(row.total),
        );
      }
    }

    /*
     * Provider health comes from the adapter, not from a table.
     *
     * With no confirmed credentials the registry returns an unconfigured provider that
     * declares zero capabilities, so this reports `configured: false` and names the
     * blocker. That is the honest reading — a green tick here without credentials
     * would be a fabrication, and this is exactly the panel where somebody would
     * trust it.
     */
    const capabilities = [...provider.capabilities()].sort();
    const payout = provider.payoutAvailability();

    return ok({
      environment,
      merchants: {
        total: Object.values(merchantsByState).reduce((sum, n) => sum + n, 0),
        byOnboardingState: merchantsByState,
        // "Active" is a real predicate — approved AND enabled for live — not a
        // synonym for "exists".
        liveEnabled: data.liveEnabled,
        pendingReview:
          (merchantsByState.pending_verification ?? 0) + (merchantsByState.under_review ?? 0),
        suspended: merchantsByState.suspended ?? 0,
      },
      transactions: {
        byStatus: transactionsByStatus,
        successfulVolume: [...volumeByCurrency].map(([currency, total]) => money(total, currency)),
      },
      settlement: {
        byStatus: settlementsByStatus,
        settledVolume: [...settledByCurrency].map(([currency, total]) => money(total, currency)),
        awaiting: data.awaitingSettlement.map((row) => ({
          count: int(row.n),
          amount: money(row.total, row.currency),
        })),
      },
      webhooks: {
        inboundByStatus: bucketMap(data.inbound),
        inboundUnverifiedSignatures: data.unverifiedSignatures,
        outboundByStatus: bucketMap(data.outbound),
        endpointsAutoDisabled: data.disabledEndpoints,
      },
      exceptions: {
        openDiscrepanciesByKind: bucketMap(data.discrepancies),
        openDiscrepancies: data.discrepancies.reduce((sum, row) => sum + int(row.n), 0),
        openUnattributedInflows: data.unattributed.map((row) => ({
          count: int(row.n),
          amount: money(row.total, row.currency),
        })),
        openComplianceEventsBySeverity: bucketMap(data.compliance),
      },
      reconciliation: data.lastRun
        ? {
            lastRun: {
              id: data.lastRun.public_id,
              status: data.lastRun.status,
              startedAt: data.lastRun.started_at,
              finishedAt: data.lastRun.finished_at,
              providerCount: int(data.lastRun.provider_count),
              localCount: int(data.lastRun.local_count),
              missingCount: int(data.lastRun.missing_count),
              duplicateCount: int(data.lastRun.duplicate_count),
              reversedCount: int(data.lastRun.reversed_count),
              amountMismatchCount: int(data.lastRun.amount_mismatch_count),
              amountDelta: money(data.lastRun.amount_delta_minor, data.lastRun.currency),
            },
          }
        : {
            /*
             * Never run. Stated explicitly instead of returning zeroed counters,
             * which would read as "reconciliation ran and found nothing wrong" —
             * the most dangerous possible misreading on this screen.
             */
            lastRun: null,
            blocked: "FLW-CRED",
            detail:
              "No reconciliation run has been recorded. Pulling the provider's transaction " +
              "listing requires confirmed Flutterwave credentials.",
          },
      api: { last24hByStatusClass: bucketMap(data.apiErrors) },
      provider: {
        name: "flutterwave",
        configured: capabilities.length > 0,
        capabilities,
        payoutReady: payout.ready,
        payoutBlockedReason: payout.blockedReason ?? null,
      },
      recentActivity: data.recentActivity.map((row) => ({
        at: row.created_at,
        action: row.action,
        actorType: row.actor_type,
        actorLabel: row.actor_label,
        targetType: row.target_type,
        targetId: row.target_id,
        merchant: row.business_public_id
          ? { id: row.business_public_id, legalName: row.legal_name }
          : null,
      })),
    });
  },
};
