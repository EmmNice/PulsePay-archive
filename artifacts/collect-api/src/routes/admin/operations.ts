/**
 * Operational monitoring: webhooks in both directions, settlement, reconciliation and
 * the exception queues.
 *
 * TWO DIRECTIONS OF WEBHOOK, AND THEY ARE NOT THE SAME PROBLEM.
 *
 *   · INBOUND (`provider_webhook_events`) is money arriving. A failure here can mean
 *     a payment was made and never credited, so the statuses are reported exactly as
 *     the engine wrote them — credited, held, unattributed, verification_failed,
 *     verification_indeterminate — rather than collapsed into ok/failed. Each is a
 *     different problem with a different resolution.
 *
 *   · OUTBOUND (`webhook_deliveries`) is a notification leaving. A failure here means
 *     a merchant does not know about a payment they did receive. Annoying, not
 *     financial, and safely retryable.
 *
 * Conflating the two — a single "webhooks" screen with one status column — is the
 * mistake that makes an operator treat a missed credit as a delivery problem.
 */
import { sql } from "drizzle-orm";
import { z } from "zod";
import { type RequestContext, ok, requireStaffActor } from "../../http/pipeline.js";
import type { RouteDefinition } from "../../http/router.js";
import { adminEnvironment, adminList, adminPage, fetchLimit, int, iso, money } from "../../admin/adminQuery.js";

const baseQuery = {
  limit: z.coerce.number().int().min(1).max(200).optional(),
  cursor: z.coerce.number().int().positive().optional(),
  environment: z.enum(["sandbox", "production"]).optional(),
  merchantId: z.string().trim().max(64).optional(),
};

// ---------------------------------------------------------------------------
// Inbound provider webhooks
// ---------------------------------------------------------------------------

export const adminInboundWebhookQuerySchema = z
  .object({
    ...baseQuery,
    status: z.string().trim().max(48).optional(),
    eventType: z.string().trim().max(64).optional(),
    signatureVerified: z.enum(["true", "false"]).optional(),
    providerEventId: z.string().trim().max(128).optional(),
  })
  .strict();

export const adminListInboundWebhooksRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/admin/webhooks/inbound",
  permission: null,
  staffPermission: "admin:webhooks:read",
  async handler(context) {
    requireStaffActor(context);
    const page = adminPage(context);
    const environment = adminEnvironment(context);
    const q = context.request.query;

    const rows = await context.deps.db.withPlatformRead(async ({ tx }) => {
      const conditions = [sql`w.environment = ${environment}::collect.environment`];

      const status = q.get("status");
      if (status) conditions.push(sql`w.status = ${status}`);
      const eventType = q.get("eventType");
      if (eventType) conditions.push(sql`w.event_type = ${eventType}`);
      const verified = q.get("signatureVerified");
      if (verified === "true") conditions.push(sql`w.signature_verified = true`);
      if (verified === "false") conditions.push(sql`w.signature_verified = false`);
      const providerEventId = q.get("providerEventId");
      if (providerEventId) conditions.push(sql`w.provider_event_id = ${providerEventId}`);
      const merchantId = q.get("merchantId");
      if (merchantId) conditions.push(sql`b.public_id = ${merchantId}`);
      if (page.before !== undefined) conditions.push(sql`w.id < ${page.before}`);

      const result = await tx.execute(sql`
        SELECT w.id AS cursor, w.provider, w.provider_event_id, w.event_type,
               w.provider_session_ref, w.amount_minor, w.currency, w.signature_verified,
               w.status, w.failure_reason, w.attempts, w.received_at, w.processed_at,
               t.public_id AS transaction_public_id, t.status::text AS transaction_status,
               b.public_id AS business_public_id, b.legal_name,
               /*
                * Duplicate detection. The unique (provider, environment,
                * provider_event_id) constraint means a redelivery cannot create a
                * second row — so a "duplicate" is a payload seen for a provider
                * transaction that already has an event, which is what this counts.
                */
               (SELECT count(*) FROM collect.provider_webhook_events d
                 WHERE d.environment = w.environment
                   AND d.provider = w.provider
                   AND d.provider_session_ref IS NOT NULL
                   AND d.provider_session_ref = w.provider_session_ref)::int AS session_event_count
          FROM collect.provider_webhook_events w
          LEFT JOIN collect.transactions t ON t.id = w.transaction_id
          LEFT JOIN collect.businesses b ON b.id = t.business_id
         WHERE ${sql.join(conditions, sql` AND `)}
         ORDER BY w.id DESC
         LIMIT ${fetchLimit(page)}
      `);
      return (result as unknown as { rows: Record<string, string | number | boolean | null>[] }).rows;
    });

    return ok({
      environment,
      ...adminList(
        rows.map((row) => ({
          cursor: row.cursor as number,
          provider: row.provider,
          providerEventId: row.provider_event_id,
          eventType: row.event_type,
          providerSessionRef: row.provider_session_ref,
          reportedAmount: money(row.amount_minor as number | null, row.currency as string | null),
          /*
           * Whether the signature verified is shown prominently. An unverified inbound
           * event is not merely a warning: the engine refuses to persist anything for
           * one, so its presence here means something is wrong with the shared secret
           * — or someone is probing the endpoint.
           */
          signatureVerified: row.signature_verified,
          processingStatus: row.status,
          failureReason: row.failure_reason,
          attempts: int(row.attempts as number),
          receivedAt: iso(row.received_at as string),
          processedAt: iso(row.processed_at as string | null),
          transaction: row.transaction_public_id
            ? { id: row.transaction_public_id, status: row.transaction_status }
            : null,
          merchant: row.business_public_id
            ? { id: row.business_public_id, legalName: row.legal_name }
            : null,
          /*
           * Attribution. A null merchant is the operationally interesting case: money
           * arrived and we could not tell whose it was, which is what the unattributed
           * inflow queue exists for.
           */
          attributed: row.business_public_id !== null,
          possibleDuplicates: Math.max(int(row.session_event_count as number) - 1, 0),
        })),
        page.limit,
      ),
    });
  },
};

// ---------------------------------------------------------------------------
// Outbound merchant webhooks
// ---------------------------------------------------------------------------

export const adminOutboundWebhookQuerySchema = z
  .object({
    ...baseQuery,
    status: z.enum(["pending", "succeeded", "failed", "exhausted"]).optional(),
    eventType: z.string().trim().max(64).optional(),
  })
  .strict();

export const adminListOutboundWebhooksRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/admin/webhooks/deliveries",
  permission: null,
  staffPermission: "admin:webhooks:read",
  async handler(context) {
    requireStaffActor(context);
    const page = adminPage(context);
    const environment = adminEnvironment(context);
    const q = context.request.query;

    const rows = await context.deps.db.withPlatformRead(async ({ tx }) => {
      const conditions = [sql`d.environment = ${environment}::collect.environment`];
      const status = q.get("status");
      if (status) conditions.push(sql`d.status = ${status}::collect.webhook_delivery_status`);
      const eventType = q.get("eventType");
      if (eventType) conditions.push(sql`e.event_type = ${eventType}`);
      const merchantId = q.get("merchantId");
      if (merchantId) conditions.push(sql`b.public_id = ${merchantId}`);
      if (page.before !== undefined) conditions.push(sql`d.id < ${page.before}`);

      const result = await tx.execute(sql`
        SELECT d.id AS cursor, d.attempt_no, d.status::text AS status, d.response_status,
               d.response_body_excerpt, d.error, d.duration_ms, d.next_retry_at,
               d.delivered_at, d.created_at,
               e.public_id AS event_public_id, e.event_type, e.created_at AS event_at,
               ep.public_id AS endpoint_public_id, ep.url, ep.is_active,
               ep.consecutive_failures, ep.disabled_at, ep.disabled_reason,
               b.public_id AS business_public_id, b.legal_name,
               t.public_id AS transaction_public_id
          FROM collect.webhook_deliveries d
          JOIN collect.webhook_events e ON e.id = d.webhook_event_id
          JOIN collect.webhook_endpoints ep ON ep.id = d.webhook_endpoint_id
          JOIN collect.businesses b ON b.id = d.business_id
          LEFT JOIN collect.transactions t ON t.id = e.transaction_id
         WHERE ${sql.join(conditions, sql` AND `)}
         ORDER BY d.id DESC
         LIMIT ${fetchLimit(page)}
      `);
      return (result as unknown as { rows: Record<string, string | number | boolean | null>[] }).rows;
    });

    return ok({
      environment,
      ...adminList(
        rows.map((row) => ({
          cursor: row.cursor as number,
          eventId: row.event_public_id,
          eventType: row.event_type,
          eventAt: iso(row.event_at as string),
          attemptNo: int(row.attempt_no as number),
          status: row.status,
          responseStatus: row.response_status,
          responseExcerpt: row.response_body_excerpt,
          error: row.error,
          durationMs: row.duration_ms,
          nextRetryAt: iso(row.next_retry_at as string | null),
          deliveredAt: iso(row.delivered_at as string | null),
          endpoint: {
            id: row.endpoint_public_id,
            url: row.url,
            isActive: row.is_active,
            consecutiveFailures: int(row.consecutive_failures as number),
            disabledAt: iso(row.disabled_at as string | null),
            disabledReason: row.disabled_reason,
          },
          merchant: { id: row.business_public_id, legalName: row.legal_name },
          transactionId: row.transaction_public_id,
          /*
           * Whether a retry is available, decided by the backend rather than by the
           * console guessing from the status. `exhausted` and `failed` are both
           * retryable by an operator; `succeeded` and `pending` are not — pending is
           * already queued and retrying it would create a second attempt racing the
           * dispatcher.
           */
          retryable: row.status === "exhausted" || row.status === "failed",
        })),
        page.limit,
      ),
    });
  },
};

// ---------------------------------------------------------------------------
// Settlements
// ---------------------------------------------------------------------------

export const adminSettlementQuerySchema = z
  .object({
    ...baseQuery,
    status: z
      .enum(["not_applicable", "awaiting_settlement", "settling", "settled", "flagged"])
      .optional(),
    currency: z.string().trim().length(3).optional(),
    reference: z.string().trim().max(128).optional(),
    settledAfter: z.string().datetime().optional(),
    settledBefore: z.string().datetime().optional(),
  })
  .strict();

export const adminListSettlementsRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/admin/settlements",
  permission: null,
  staffPermission: "admin:settlements:read",
  async handler(context) {
    requireStaffActor(context);
    const page = adminPage(context);
    const environment = adminEnvironment(context);
    const q = context.request.query;

    const rows = await context.deps.db.withPlatformRead(async ({ tx }) => {
      const conditions = [sql`s.environment = ${environment}::collect.environment`];
      const status = q.get("status");
      if (status) conditions.push(sql`s.status = ${status}::collect.settlement_status`);
      const currency = q.get("currency");
      if (currency) conditions.push(sql`s.currency = ${currency.toUpperCase()}`);
      const reference = q.get("reference");
      if (reference) {
        conditions.push(sql`(s.provider_settlement_id = ${reference} OR s.destination_reference = ${reference})`);
      }
      const merchantId = q.get("merchantId");
      if (merchantId) conditions.push(sql`b.public_id = ${merchantId}`);
      const after = q.get("settledAfter");
      if (after) conditions.push(sql`s.settled_at >= ${after}::timestamptz`);
      const before = q.get("settledBefore");
      if (before) conditions.push(sql`s.settled_at <= ${before}::timestamptz`);
      if (page.before !== undefined) conditions.push(sql`s.id < ${page.before}`);

      const result = await tx.execute(sql`
        SELECT s.id AS cursor, s.public_id, s.provider, s.provider_settlement_id,
               s.currency, s.gross_amount_minor, s.net_amount_minor, s.fee_amount_minor,
               s.provider_status, s.status::text AS status,
               s.destination::text AS destination, s.destination_reference,
               s.charge_count, s.due_at, s.settled_at, s.flagged_reason, s.synced_at,
               b.public_id AS business_public_id, b.legal_name,
               (SELECT count(*) FROM collect.settlement_items i
                 WHERE i.settlement_id = s.id)::int AS item_count
          FROM collect.settlements s
          LEFT JOIN collect.businesses b ON b.id = s.business_id
         WHERE ${sql.join(conditions, sql` AND `)}
         ORDER BY s.id DESC
         LIMIT ${fetchLimit(page)}
      `);
      return (result as unknown as { rows: Record<string, string | number | null>[] }).rows;
    });

    return ok({
      environment,
      ...adminList(
        rows.map((row) => {
          const currency = row.currency as string;
          const itemCount = int(row.item_count as number);
          return {
            cursor: row.cursor as number,
            id: row.public_id,
            provider: row.provider,
            providerSettlementId: row.provider_settlement_id,
            amounts: {
              gross: money(row.gross_amount_minor as number, currency),
              fee: money(row.fee_amount_minor as number, currency),
              net: money(row.net_amount_minor as number, currency),
            },
            /*
             * BOTH statuses. The provider's verbatim string is kept alongside our
             * normalised one precisely so an unrecognised provider status is visible
             * rather than silently mapped into a bucket that looks fine.
             */
            providerStatus: row.provider_status,
            status: row.status,
            destination: row.destination,
            destinationReference: row.destination_reference,
            chargeCount: row.charge_count,
            dueAt: iso(row.due_at as string | null),
            settledAt: iso(row.settled_at as string | null),
            flaggedReason: row.flagged_reason,
            syncedAt: iso(row.synced_at as string | null),
            // Null for a pooled settlement covering several merchants, which is a
            // legitimate shape rather than missing data.
            merchant: row.business_public_id
              ? { id: row.business_public_id, legalName: row.legal_name }
              : null,
            itemCount,
            /*
             * Whether the provider disclosed WHICH transactions this settlement covers.
             * Without it, `recordSettlement` stores the settlement and posts nothing —
             * attributing an aggregate without disclosure would mean inventing which
             * merchants got paid.
             */
            membershipDisclosed: itemCount > 0,
            ...(itemCount === 0
              ? {
                  blocked: "FLW-SETTLEMENT-APPROVAL",
                  detail:
                    "The provider disclosed no per-transaction membership for this settlement, " +
                    "so no ledger movement was posted and no transaction was marked settled.",
                }
              : {}),
          };
        }),
        page.limit,
      ),
    });
  },
};

// ---------------------------------------------------------------------------
// Reconciliation
// ---------------------------------------------------------------------------

export const adminListReconciliationRunsRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/admin/reconciliation/runs",
  permission: null,
  staffPermission: "admin:reconciliation:read",
  async handler(context) {
    requireStaffActor(context);
    const page = adminPage(context);
    const environment = adminEnvironment(context);

    const rows = await context.deps.db.withPlatformRead(async ({ tx }) => {
      const conditions = [sql`environment = ${environment}::collect.environment`];
      if (page.before !== undefined) conditions.push(sql`id < ${page.before}`);

      const result = await tx.execute(sql`
        SELECT id AS cursor, public_id, provider, window_start, window_end, status,
               provider_count, local_count, missing_count, duplicate_count,
               reversed_count, amount_mismatch_count, amount_delta_minor, currency,
               findings, error, started_at, finished_at
          FROM collect.reconciliation_runs
         WHERE ${sql.join(conditions, sql` AND `)}
         ORDER BY id DESC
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
          provider: row.provider,
          window: { start: iso(row.window_start as string), end: iso(row.window_end as string) },
          status: row.status,
          counts: {
            provider: int(row.provider_count as number),
            local: int(row.local_count as number),
            missing: int(row.missing_count as number),
            duplicate: int(row.duplicate_count as number),
            reversed: int(row.reversed_count as number),
            amountMismatch: int(row.amount_mismatch_count as number),
          },
          /*
           * Signed: provider total minus local total. The sign is the whole
           * diagnostic — positive means the provider believes it received more than we
           * recorded, which is money that may never have been credited.
           */
          amountDelta: money(row.amount_delta_minor as number | null, row.currency as string | null),
          findings: row.findings,
          error: row.error,
          startedAt: iso(row.started_at as string),
          finishedAt: iso(row.finished_at as string | null),
        })),
        page.limit,
      ),
      // Stated on the list itself, so an empty screen is explained rather than merely
      // empty.
      note:
        "Runs are recorded when a reconciliation is executed against a provider transaction " +
        "listing. Pulling that listing live requires confirmed Flutterwave credentials (FLW-CRED).",
    });
  },
};

export const adminDiscrepancyQuerySchema = z
  .object({
    ...baseQuery,
    state: z.enum(["open", "resolved", "returned", "written_off"]).optional(),
    kind: z.string().trim().max(64).optional(),
  })
  .strict();

export const adminListDiscrepanciesRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/admin/reconciliation/discrepancies",
  permission: null,
  staffPermission: "admin:reconciliation:read",
  async handler(context) {
    requireStaffActor(context);
    const page = adminPage(context);
    const environment = adminEnvironment(context);
    const q = context.request.query;

    const rows = await context.deps.db.withPlatformRead(async ({ tx }) => {
      const conditions = [sql`d.environment = ${environment}::collect.environment`];
      // Defaults to OPEN. A queue screen that defaulted to "everything" would bury
      // the twelve things needing attention under ten thousand resolved ones.
      const state = q.get("state") ?? "open";
      conditions.push(sql`d.state = ${state}::collect.unattributed_state`);
      const kind = q.get("kind");
      if (kind) conditions.push(sql`d.kind = ${kind}::collect.discrepancy_kind`);
      const merchantId = q.get("merchantId");
      if (merchantId) conditions.push(sql`b.public_id = ${merchantId}`);
      if (page.before !== undefined) conditions.push(sql`d.id < ${page.before}`);

      const result = await tx.execute(sql`
        SELECT d.id AS cursor, d.public_id, d.kind::text AS kind,
               d.expected_amount_minor, d.actual_amount_minor, d.currency, d.detail,
               d.state::text AS state, d.resolution_note, d.resolved_by, d.resolved_at,
               d.created_at, d.provider, d.provider_transaction_id,
               b.public_id AS business_public_id, b.legal_name,
               t.public_id AS transaction_public_id, t.status::text AS transaction_status,
               p.public_id AS payment_public_id, p.reference AS payment_reference
          FROM collect.payment_discrepancies d
          JOIN collect.businesses b ON b.id = d.business_id
          LEFT JOIN collect.transactions t ON t.id = d.transaction_id
          LEFT JOIN collect.payments p ON p.id = d.payment_id
         WHERE ${sql.join(conditions, sql` AND `)}
         ORDER BY d.id DESC
         LIMIT ${fetchLimit(page)}
      `);
      return (result as unknown as { rows: Record<string, string | number | null>[] }).rows;
    });

    return ok({
      environment,
      ...adminList(
        rows.map((row) => {
          const currency = row.currency as string | null;
          const expected = row.expected_amount_minor as number | null;
          const actual = row.actual_amount_minor as number | null;
          return {
            cursor: row.cursor as number,
            id: row.public_id,
            kind: row.kind,
            // BOTH figures are kept, never reconciled into one. Which is larger, and
            // by how much, is the entire content of an amount discrepancy.
            expected: money(expected, currency),
            actual: money(actual, currency),
            delta:
              expected !== null && actual !== null && currency
                ? money(Number(actual) - Number(expected), currency)
                : null,
            detail: row.detail,
            state: row.state,
            resolutionNote: row.resolution_note,
            resolvedBy: row.resolved_by,
            resolvedAt: iso(row.resolved_at as string | null),
            createdAt: iso(row.created_at as string),
            provider: { name: row.provider, transactionId: row.provider_transaction_id },
            merchant: { id: row.business_public_id, legalName: row.legal_name },
            transaction: row.transaction_public_id
              ? { id: row.transaction_public_id, status: row.transaction_status }
              : null,
            payment: row.payment_public_id
              ? { id: row.payment_public_id, reference: row.payment_reference }
              : null,
          };
        }),
        page.limit,
      ),
    });
  },
};

export const adminListUnattributedRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/admin/reconciliation/unattributed",
  permission: null,
  staffPermission: "admin:reconciliation:read",
  async handler(context) {
    requireStaffActor(context);
    const page = adminPage(context);
    const environment = adminEnvironment(context);
    const state = context.request.query.get("state") ?? "open";

    const rows = await context.deps.db.withPlatformRead(async ({ tx }) => {
      const conditions = [
        sql`u.environment = ${environment}::collect.environment`,
        sql`u.state = ${state}::collect.unattributed_state`,
      ];
      if (page.before !== undefined) conditions.push(sql`u.id < ${page.before}`);

      const result = await tx.execute(sql`
        SELECT u.id AS cursor, u.public_id, u.provider, u.provider_transaction_id,
               u.provider_session_ref, u.destination_account_number, u.provider_tx_ref,
               u.amount_minor, u.currency, u.reason, u.state::text AS state,
               u.resolution_note, u.resolved_by, u.resolved_at, u.created_at,
               b.public_id AS resolved_business_public_id, b.legal_name,
               t.public_id AS resolved_transaction_public_id
          FROM collect.unattributed_inflows u
          LEFT JOIN collect.businesses b ON b.id = u.resolved_business_id
          LEFT JOIN collect.transactions t ON t.id = u.resolved_transaction_id
         WHERE ${sql.join(conditions, sql` AND `)}
         ORDER BY u.id DESC
         LIMIT ${fetchLimit(page)}
      `);
      return (result as unknown as { rows: Record<string, string | number | null>[] }).rows;
    });

    return ok({
      environment,
      ...adminList(
        rows.map((row) => ({
          cursor: row.cursor as number,
          id: row.public_id,
          provider: row.provider,
          providerTransactionId: row.provider_transaction_id,
          providerSessionRef: row.provider_session_ref,
          /*
           * The destination account number is the attribution key: a virtual account
           * belongs to one merchant, so this is usually how an unattributed inflow gets
           * resolved. Shown for that reason and not as an incidental field.
           */
          destinationAccountNumber: row.destination_account_number,
          providerTxRef: row.provider_tx_ref,
          amount: money(row.amount_minor as number, row.currency as string),
          reason: row.reason,
          state: row.state,
          resolutionNote: row.resolution_note,
          resolvedBy: row.resolved_by,
          resolvedAt: iso(row.resolved_at as string | null),
          receivedAt: iso(row.created_at as string),
          resolvedMerchant: row.resolved_business_public_id
            ? { id: row.resolved_business_public_id, legalName: row.legal_name }
            : null,
          resolvedTransactionId: row.resolved_transaction_public_id,
        })),
        page.limit,
      ),
      note:
        "Money that arrived and could not be attributed to a payment. Never discarded: an open " +
        "row here is real money awaiting an explanation.",
    });
  },
};
