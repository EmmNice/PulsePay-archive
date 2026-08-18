/**
 * Transaction investigation, and the payment trace.
 *
 * THE TRACE IS THE POINT OF THIS FILE.
 *
 * The requirement asks an operator to be able to follow
 *
 *   PulsePay transaction → payment attempt → provider transaction → webhook event
 *   → verification → settlement record
 *
 * and that is only possible because the schema keeps the correlation identifiers to
 * do it: `transactions.provider_transaction_id`, `provider_webhook_events`'s unique
 * `(provider, environment, provider_event_id)`, `payment_attempts` per provider
 * interaction, and `payment_state_transitions` — which is written by a database
 * trigger, not by the application, so the history cannot have gaps even if someone
 * ran an UPDATE by hand.
 *
 * Where a link genuinely does not exist, the trace says so. An empty array is an
 * answer: "no webhook was ever received for this payment" is frequently the
 * explanation an operator is looking for, and inventing a plausible entry would
 * destroy the only evidence.
 */
import { sql } from "drizzle-orm";
import { z } from "zod";
import { errors } from "../../http/errors.js";
import { type RequestContext, ok, requireStaffActor } from "../../http/pipeline.js";
import type { RouteDefinition } from "../../http/router.js";
import { adminEnvironment, adminList, adminPage, fetchLimit, int, iso, money } from "../../admin/adminQuery.js";

export const adminTransactionQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(200).optional(),
    cursor: z.coerce.number().int().positive().optional(),
    environment: z.enum(["sandbox", "production"]).optional(),
    merchantId: z.string().trim().max(64).optional(),
    status: z
      .enum(["created", "pending", "successful", "failed", "cancelled", "expired", "reversed"])
      .optional(),
    settlementStatus: z
      .enum(["not_applicable", "awaiting_settlement", "settling", "settled", "flagged"])
      .optional(),
    currency: z.string().trim().length(3).optional(),
    paymentMethod: z.string().trim().max(32).optional(),
    provider: z.string().trim().max(32).optional(),
    /** Matches a PulsePay reference, a provider transaction id or a provider reference. */
    reference: z.string().trim().max(128).optional(),
    createdAfter: z.string().datetime().optional(),
    createdBefore: z.string().datetime().optional(),
  })
  .strict();

interface TransactionRow {
  cursor: number;
  public_id: string;
  pulsepay_reference: string;
  status: string;
  settlement_status: string;
  currency: string;
  gross_amount_minor: string | number;
  provider_fee_minor: string | number | null;
  platform_fee_minor: string | number | null;
  net_amount_minor: string | number | null;
  settled_amount_minor: string | number | null;
  refunded_amount_minor: string | number | null;
  provider: string;
  provider_transaction_id: string | null;
  provider_reference: string | null;
  payment_method_code: string | null;
  failure_code: string | null;
  failure_message: string | null;
  created_at: string;
  completed_at: string | null;
  settled_at: string | null;
  reversed_at: string | null;
  business_public_id: string;
  legal_name: string;
  payment_public_id: string | null;
  payment_reference: string | null;
  customer_email: string | null;
}

export const adminListTransactionsRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/admin/transactions",
  permission: null,
  staffPermission: "admin:transactions:read",
  async handler(context) {
    requireStaffActor(context);
    const page = adminPage(context);
    const environment = adminEnvironment(context);
    const q = context.request.query;

    const rows = await context.deps.db.withPlatformRead(async ({ tx }) => {
      const conditions = [sql`t.environment = ${environment}::collect.environment`];

      const merchantId = q.get("merchantId");
      if (merchantId) conditions.push(sql`b.public_id = ${merchantId}`);

      const status = q.get("status");
      if (status) conditions.push(sql`t.status = ${status}::collect.transaction_status`);

      const settlementStatus = q.get("settlementStatus");
      if (settlementStatus) {
        conditions.push(sql`t.settlement_status = ${settlementStatus}::collect.settlement_status`);
      }

      const currency = q.get("currency");
      if (currency) conditions.push(sql`t.currency = ${currency.toUpperCase()}`);

      const paymentMethod = q.get("paymentMethod");
      if (paymentMethod) conditions.push(sql`p.payment_method_code = ${paymentMethod}`);

      const provider = q.get("provider");
      if (provider) conditions.push(sql`t.provider = ${provider}`);

      /*
       * One reference box, three possible identifiers. An operator holding a
       * reference from a support ticket does not know — and should not need to know —
       * whether it is ours or the provider's.
       */
      const reference = q.get("reference");
      if (reference) {
        conditions.push(sql`(
          t.pulsepay_reference = ${reference}
          OR t.provider_transaction_id = ${reference}
          OR t.provider_reference = ${reference}
          OR p.reference = ${reference}
        )`);
      }

      const createdAfter = q.get("createdAfter");
      if (createdAfter) conditions.push(sql`t.created_at >= ${createdAfter}::timestamptz`);
      const createdBefore = q.get("createdBefore");
      if (createdBefore) conditions.push(sql`t.created_at <= ${createdBefore}::timestamptz`);

      if (page.before !== undefined) conditions.push(sql`t.id < ${page.before}`);

      const result = await tx.execute(sql`
        SELECT t.id AS cursor, t.public_id, t.pulsepay_reference,
               t.status::text AS status, t.settlement_status::text AS settlement_status,
               t.currency, t.gross_amount_minor, t.provider_fee_minor, t.platform_fee_minor,
               t.net_amount_minor, t.settled_amount_minor, t.refunded_amount_minor,
               t.provider, t.provider_transaction_id, t.provider_reference,
               p.payment_method_code, t.failure_code, t.failure_message,
               t.created_at, t.completed_at, t.settled_at, t.reversed_at,
               b.public_id AS business_public_id, b.legal_name,
               p.public_id AS payment_public_id, p.reference AS payment_reference,
               c.email AS customer_email
          FROM collect.transactions t
          JOIN collect.businesses b ON b.id = t.business_id
          LEFT JOIN collect.payments p ON p.id = t.payment_id
          LEFT JOIN collect.customers c ON c.id = t.customer_id
         WHERE ${sql.join(conditions, sql` AND `)}
         ORDER BY t.id DESC
         LIMIT ${fetchLimit(page)}
      `);
      return (result as unknown as { rows: TransactionRow[] }).rows;
    });

    return ok({
      environment,
      ...adminList(
        rows.map((row) => ({
          cursor: row.cursor,
          id: row.public_id,
          pulsepayReference: row.pulsepay_reference,
          status: row.status,
          settlementStatus: row.settlement_status,
          amounts: {
            gross: money(row.gross_amount_minor, row.currency),
            providerFee: money(row.provider_fee_minor, row.currency),
            platformFee: money(row.platform_fee_minor, row.currency),
            net: money(row.net_amount_minor, row.currency),
            settled: money(row.settled_amount_minor, row.currency),
            refunded: money(row.refunded_amount_minor, row.currency),
          },
          paymentMethod: row.payment_method_code,
          /*
           * Provider fields ARE shown here. The merchant does not need to know the
           * provider's implementation, but this is an internal operational tool and an
           * operator cannot reconcile against Flutterwave without Flutterwave's
           * identifiers. Provider SECRETS are a different matter and appear nowhere.
           */
          provider: {
            name: row.provider,
            transactionId: row.provider_transaction_id,
            reference: row.provider_reference,
          },
          failure: row.failure_code ? { code: row.failure_code, message: row.failure_message } : null,
          merchant: { id: row.business_public_id, legalName: row.legal_name },
          payment: row.payment_public_id
            ? { id: row.payment_public_id, reference: row.payment_reference }
            : null,
          customerEmail: row.customer_email,
          createdAt: iso(row.created_at),
          completedAt: iso(row.completed_at),
          settledAt: iso(row.settled_at),
          reversedAt: iso(row.reversed_at),
        })),
        page.limit,
      ),
    });
  },
};

/**
 * The full trace for one transaction.
 *
 * Keyed on the transaction's public id rather than the payment's, because the
 * transaction is the authoritative financial record — a payment is the merchant's
 * intent and there can be one without money ever moving.
 */
export const adminTraceTransactionRoute: RouteDefinition<RequestContext> = {
  method: "GET",
  path: "/v1/admin/transactions/:transactionId",
  permission: null,
  staffPermission: "admin:payments:read",
  async handler(context) {
    requireStaffActor(context);
    const transactionId = context.params.transactionId;
    if (!transactionId) throw errors.validation("A transaction id is required.");

    const trace = await context.deps.db.withPlatformRead(async ({ tx }) => {
      const core = (
        await tx.execute(sql`
          SELECT t.id, t.public_id, t.pulsepay_reference, t.status::text AS status,
                 t.settlement_status::text AS settlement_status, t.currency,
                 t.gross_amount_minor, t.provider_fee_minor, t.platform_fee_minor,
                 t.stamp_duty_minor, t.vat_minor, t.net_amount_minor,
                 t.settled_amount_minor, t.refunded_amount_minor,
                 t.provider, t.provider_transaction_id, t.provider_reference,
                 t.provider_session_ref, t.failure_code, t.failure_message,
                 t.environment::text AS environment,
                 t.created_at, t.authorized_at, t.completed_at, t.settled_at, t.reversed_at,
                 t.meta,
                 b.public_id AS business_public_id, b.legal_name,
                 p.id AS payment_id, p.public_id AS payment_public_id, p.reference,
                 p.status::text AS payment_status, p.amount_minor AS payment_amount_minor,
                 p.payment_method_code, p.created_via::text AS created_via,
                 p.expires_at, p.description,
                 c.public_id AS customer_public_id, c.email AS customer_email, c.name AS customer_name,
                 s.public_id AS settlement_public_id, s.provider_settlement_id,
                 s.status::text AS settlement_record_status, s.settled_at AS settlement_settled_at,
                 s.net_amount_minor AS settlement_net_minor, s.currency AS settlement_currency,
                 va.account_number AS virtual_account_number, va.bank_name AS virtual_account_bank,
                 va.expected_amount_minor
            FROM collect.transactions t
            JOIN collect.businesses b ON b.id = t.business_id
            LEFT JOIN collect.payments p ON p.id = t.payment_id
            LEFT JOIN collect.customers c ON c.id = t.customer_id
            LEFT JOIN collect.settlements s ON s.id = t.settlement_id
            LEFT JOIN collect.virtual_accounts va ON va.id = p.virtual_account_id
           WHERE t.public_id = ${transactionId}
           LIMIT 1
        `)
      ) as unknown as { rows: Record<string, string | number | boolean | null>[] };

      const row = core.rows[0];
      if (!row) return null;

      const internalId = row.id as number;
      const paymentId = row.payment_id as number | null;

      /*
       * One row per provider interaction, with masked request/response excerpts.
       *
       * Keyed on `payment_id`, because `payment_attempts` has no transaction column: an
       * attempt is made against the merchant's payment and may fail before any
       * transaction exists. A transaction with no payment therefore has no attempts,
       * which is a real state rather than missing data.
       */
      const attempts = paymentId
        ? ((await tx.execute(sql`
            SELECT attempt_no, provider, payment_method_code, provider_transaction_id,
                   request_trace_id, next_action_type, provider_status, issuer_code, issuer_type,
                   error_code, error_message, latency_ms, request_excerpt, response_excerpt,
                   created_at
              FROM collect.payment_attempts
             WHERE payment_id = ${paymentId}
             ORDER BY attempt_no ASC
          `)) as unknown as { rows: Record<string, unknown>[] })
        : { rows: [] as Record<string, unknown>[] };

      /*
       * The status history. Written by the `record_status_transition` database
       * trigger, so it reflects what actually happened to the row rather than what
       * the application believes it did — including a change made by an ad-hoc SQL
       * session.
       */
      const transitions = (
        await tx.execute(sql`
          SELECT from_status, to_status, source, reason, actor_type, actor_id, created_at
            FROM collect.payment_state_transitions
           WHERE transaction_id = ${internalId}
              OR payment_id = ${paymentId ?? -1}
           ORDER BY id ASC
        `)
      ) as unknown as { rows: Record<string, unknown>[] };

      /*
       * Inbound provider webhooks, correlated on `transaction_id`.
       *
       * That column was previously never written: the delivery row is inserted BEFORE
       * attribution, so it was always null and the only remaining link was the
       * provider-shaped `payload` blob. `markDeliveryProcessed` now records the
       * attributed transaction, which is what makes this join real rather than a query
       * that parses a provider's JSON shape — the exact coupling the provider
       * abstraction exists to prevent.
       *
       * Deliberately NOT correlated on the merchant reference: a static virtual account
       * returns the same reference for every inflow, so joining on it would conflate
       * distinct payments into one another's history.
       */
      const inbound = (
        await tx.execute(sql`
          SELECT provider, provider_event_id, event_type, provider_session_ref,
                 amount_minor, currency, signature_verified, status, failure_reason,
                 attempts, received_at, processed_at
            FROM collect.provider_webhook_events
           WHERE transaction_id = ${internalId}
           ORDER BY received_at ASC
        `)
      ) as unknown as { rows: Record<string, unknown>[] };

      // What the provider itself reported, as discovered by webhook, verify or pull.
      const providerRecords = (
        await tx.execute(sql`
          SELECT provider, provider_transaction_id, status, amount_minor, currency,
                 fee_minor, payment_method, discovered_via, occurred_at, created_at
            FROM collect.provider_transactions
           WHERE transaction_id = ${internalId}
              OR provider_transaction_id = ${row.provider_transaction_id ?? "\u0000none"}
           ORDER BY created_at ASC
        `)
      ) as unknown as { rows: Record<string, unknown>[] };

      // Outbound notifications to the merchant, one row per attempt.
      const outbound = (
        await tx.execute(sql`
          SELECT e.event_type, e.created_at AS event_at,
                 d.attempt_no, d.status::text AS status, d.response_status,
                 d.error, d.duration_ms, d.next_retry_at, d.delivered_at,
                 ep.url, ep.public_id AS endpoint_public_id
            FROM collect.webhook_events e
            LEFT JOIN collect.webhook_deliveries d ON d.webhook_event_id = e.id
            LEFT JOIN collect.webhook_endpoints ep ON ep.id = d.webhook_endpoint_id
           WHERE e.transaction_id = ${internalId}
           ORDER BY e.id ASC, d.attempt_no ASC
        `)
      ) as unknown as { rows: Record<string, unknown>[] };

      // The double-entry postings. This is what makes the money verifiable rather
      // than merely reported.
      const ledger = (
        await tx.execute(sql`
          SELECT lt.public_id AS group_public_id, lt.entry_type::text AS group_entry_type,
                 lt.description, lt.occurred_at,
                 le.direction::text AS direction, le.amount_minor, le.currency,
                 le.entry_type::text AS entry_type, la.code AS account_code,
                 la.kind::text AS account_kind, le.memo
            FROM collect.ledger_transactions lt
            JOIN collect.ledger_entries le ON le.ledger_transaction_id = lt.id
            JOIN collect.ledger_accounts la ON la.id = le.ledger_account_id
           WHERE lt.transaction_id = ${internalId}
           ORDER BY lt.id ASC, le.id ASC
        `)
      ) as unknown as { rows: Record<string, unknown>[] };

      const fees = (
        await tx.execute(sql`
          SELECT fee_type, amount_minor, currency, source::text AS source,
                 bearer::text AS bearer, calculation_note, created_at
            FROM collect.transaction_fees
           WHERE transaction_id = ${internalId}
           ORDER BY id ASC
        `)
      ) as unknown as { rows: Record<string, unknown>[] };

      const discrepancies = (
        await tx.execute(sql`
          SELECT public_id, kind::text AS kind, expected_amount_minor, actual_amount_minor,
                 currency, detail, state::text AS state, resolution_note, resolved_by,
                 resolved_at, created_at
            FROM collect.payment_discrepancies
           WHERE transaction_id = ${internalId}
           ORDER BY id ASC
        `)
      ) as unknown as { rows: Record<string, unknown>[] };

      return {
        row,
        attempts: attempts.rows,
        transitions: transitions.rows,
        inbound: inbound.rows,
        providerRecords: providerRecords.rows,
        outbound: outbound.rows,
        ledger: ledger.rows,
        fees: fees.rows,
        discrepancies: discrepancies.rows,
      };
    });

    if (!trace) throw errors.notFound("Transaction");
    const r = trace.row;
    const currency = r.currency as string;

    /*
     * A single plain-language reading of where this payment stands.
     *
     * Derived from the two orthogonal status dimensions rather than stored, because
     * `status` and `settlement_status` answer different questions and an operator
     * reading only one of them draws the wrong conclusion — a `successful` transaction
     * that is `awaiting_settlement` means the merchant has been credited in our ledger
     * and the money has not yet arrived from the provider.
     */
    const disposition = ((): string => {
      if (r.status === "reversed") return "reversed";
      if (r.status === "failed") return "failed";
      if (r.status === "cancelled") return "cancelled";
      if (r.status === "expired") return "expired";
      if (r.status === "successful") {
        if (r.settlement_status === "settled") return "settled";
        if (r.settlement_status === "flagged") return "settlement_flagged";
        return "credited_awaiting_settlement";
      }
      // `created` or `pending`: money has not been confirmed either way. Explicitly
      // not called "failed" — the most common and most damaging misreading.
      return trace.inbound.length > 0 ? "awaiting_provider_verification" : "pending";
    })();

    return ok({
      transaction: {
        id: r.public_id,
        pulsepayReference: r.pulsepay_reference,
        environment: r.environment,
        status: r.status,
        settlementStatus: r.settlement_status,
        disposition,
        amounts: {
          gross: money(r.gross_amount_minor as number, currency),
          providerFee: money(r.provider_fee_minor as number | null, currency),
          platformFee: money(r.platform_fee_minor as number | null, currency),
          stampDuty: money(r.stamp_duty_minor as number | null, currency),
          vat: money(r.vat_minor as number | null, currency),
          net: money(r.net_amount_minor as number | null, currency),
          settled: money(r.settled_amount_minor as number | null, currency),
          refunded: money(r.refunded_amount_minor as number | null, currency),
        },
        failure: r.failure_code ? { code: r.failure_code, message: r.failure_message } : null,
        timestamps: {
          createdAt: iso(r.created_at as string),
          authorizedAt: iso(r.authorized_at as string | null),
          completedAt: iso(r.completed_at as string | null),
          settledAt: iso(r.settled_at as string | null),
          reversedAt: iso(r.reversed_at as string | null),
        },
      },
      merchant: { id: r.business_public_id, legalName: r.legal_name },
      customer: r.customer_public_id
        ? { id: r.customer_public_id, email: r.customer_email, name: r.customer_name }
        : null,
      payment: r.payment_public_id
        ? {
            id: r.payment_public_id,
            reference: r.reference,
            status: r.payment_status,
            requestedAmount: money(r.payment_amount_minor as number, currency),
            paymentMethod: r.payment_method_code,
            createdVia: r.created_via,
            description: r.description,
            expiresAt: iso(r.expires_at as string | null),
            virtualAccount: r.virtual_account_number
              ? {
                  accountNumber: r.virtual_account_number,
                  bankName: r.virtual_account_bank,
                  /*
                   * The amount the provider QUOTED to the payer, which for a dynamic
                   * virtual account is fee-inclusive and therefore legitimately
                   * differs from the payment's face amount. Shown because an operator
                   * investigating an "overpayment" needs to see that the difference
                   * was quoted, not unexpected.
                   */
                  expectedAmount: money(r.expected_amount_minor as number | null, currency),
                }
              : null,
          }
        : null,
      provider: {
        name: r.provider,
        transactionId: r.provider_transaction_id,
        reference: r.provider_reference,
        sessionRef: r.provider_session_ref,
        /*
         * `provider_transactions` is the reconciliation spine — what the provider
         * itself listed, independent of what we recorded. It is populated by a
         * reconciliation pull, and NOTHING writes it today: pulling the listing needs
         * confirmed credentials.
         *
         * So this is normally empty even for a perfectly healthy credited payment, and
         * that had to be said rather than left as an absence. An operator seeing an
         * empty "provider records" section on a successful payment would otherwise
         * reasonably conclude the provider had no record of it — which is the single
         * most alarming thing this screen could imply.
         */
        records: trace.providerRecords,
        recordsNote:
          trace.providerRecords.length === 0
            ? {
                blocked: "FLW-CRED",
                detail:
                  "Independent provider records come from a reconciliation pull, which requires " +
                  "confirmed Flutterwave credentials. An empty list here does not mean the " +
                  "provider has no record of this payment — the inbound webhook and the " +
                  "verification below are what confirmed it.",
              }
            : null,
      },
      settlement: r.settlement_public_id
        ? {
            id: r.settlement_public_id,
            providerSettlementId: r.provider_settlement_id,
            status: r.settlement_record_status,
            settledAt: iso(r.settlement_settled_at as string | null),
            net: money(r.settlement_net_minor as number | null, r.settlement_currency as string),
          }
        : null,
      attempts: trace.attempts,
      statusHistory: trace.transitions,
      inboundWebhooks: trace.inbound,
      outboundWebhooks: trace.outbound,
      ledger: trace.ledger,
      fees: trace.fees,
      discrepancies: trace.discrepancies,
      /*
       * What this trace cannot tell you, stated rather than left as an absence.
       *
       * `net_amount_minor` is incomplete whenever the provider has not reported its
       * fee, because provider fees are never computed or assumed — the schedule for
       * this account is unconfirmed (FLW-LIMITS-FEES). An operator comparing net
       * against a bank statement needs to know that.
       */
      limitations:
        r.provider_fee_minor === null && r.status === "successful"
          ? [
              {
                blocked: "FLW-LIMITS-FEES",
                detail:
                  "The provider reported no fee for this transaction, so the net amount excludes " +
                  "it. Provider fees are never estimated; this resolves at settlement.",
              },
            ]
          : [],
    });
  },
};
