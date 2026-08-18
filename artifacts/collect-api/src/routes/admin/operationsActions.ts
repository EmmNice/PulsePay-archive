/**
 * Resolving exceptions, and retrying a delivery.
 *
 * THE RULE THAT GOVERNS THIS WHOLE FILE: none of these actions changes a financial
 * figure.
 *
 * Resolving a discrepancy records that a human looked at it and what they concluded.
 * It does not adjust an amount, a fee, a balance or a ledger entry — and it cannot,
 * because `ledger_entries` is append-only by database trigger and the correction for a
 * genuine posting error is a compensating entry, which is a finance workflow rather
 * than a text box on an admin screen. The requirement is explicit that financial
 * records must not be altered to make them match; the schema makes that structural
 * rather than a matter of restraint.
 *
 * The retry is the same principle applied to delivery: it re-sends an EXISTING event,
 * whose payload lives in an append-only table, so a retry cannot change what the
 * merchant is told and cannot produce a second financial effect.
 */
import { sql } from "drizzle-orm";
import { z } from "zod";
import { auditFromRequest } from "../../audit/context.js";
import { errors } from "../../http/errors.js";
import { type RequestContext, ok, requireStaffActor } from "../../http/pipeline.js";
import type { RouteDefinition } from "../../http/router.js";

/**
 * The shared resolution vocabulary.
 *
 * `payment_discrepancies` and `unattributed_inflows` both use `unattributed_state`, so
 * the two queues speak one language: an operator learns four words, not eight.
 *
 * `open` is absent on purpose — this endpoint resolves, and re-opening a resolved
 * exception is not a supported action. The database CHECK requires a non-open state to
 * carry both `resolved_at` and a note, so a resolution without an explanation cannot
 * be stored.
 */
const resolutionSchema = z
  .object({
    state: z.enum(["resolved", "returned", "written_off"]),
    note: z.string().trim().min(10).max(1000),
  })
  .strict();

export const resolveDiscrepancySchema = resolutionSchema;

export const adminResolveDiscrepancyRoute: RouteDefinition<RequestContext> = {
  method: "POST",
  path: "/v1/admin/reconciliation/discrepancies/:discrepancyId/resolve",
  permission: null,
  staffPermission: "admin:reconciliation:write",
  async handler(context) {
    const staff = requireStaffActor(context);
    const body = resolveDiscrepancySchema.parse(context.body);
    const discrepancyId = context.params.discrepancyId;
    if (!discrepancyId) throw errors.validation("A discrepancy id is required.");

    const outcome = await context.deps.db.withService(async ({ tx }) => {
      const existing = (
        await tx.execute(sql`
          SELECT id, public_id, business_id, kind::text AS kind, state::text AS state,
                 expected_amount_minor, actual_amount_minor, currency, resolution_note
            FROM collect.payment_discrepancies
           WHERE public_id = ${discrepancyId}
           LIMIT 1
        `)
      ) as unknown as {
        rows: {
          id: number;
          public_id: string;
          business_id: number;
          kind: string;
          state: string;
          expected_amount_minor: string | number | null;
          actual_amount_minor: string | number | null;
          currency: string | null;
          resolution_note: string | null;
        }[];
      };

      const row = existing.rows[0];
      if (!row) return { kind: "not_found" as const };
      if (row.state !== "open") return { kind: "already" as const, row };

      /*
       * The UPDATE names exactly four columns, and none of them is monetary.
       *
       * `expected_amount_minor` and `actual_amount_minor` are left untouched
       * deliberately: they are the evidence of what disagreed, and a resolution that
       * edited them would destroy the only record of the discrepancy while appearing
       * to fix it.
       */
      const updated = await tx.execute(sql`
        UPDATE collect.payment_discrepancies
           SET state           = ${body.state}::collect.unattributed_state,
               resolution_note = ${body.note},
               resolved_by     = ${`platform_staff:${staff.staffId}`},
               resolved_at     = now()
         WHERE id = ${row.id} AND state = 'open'
         RETURNING public_id, state::text AS state, resolved_at
      `);

      const after = (updated as unknown as { rows: Record<string, unknown>[] }).rows[0];
      return after ? { kind: "resolved" as const, row, after } : { kind: "race" as const, row };
    });

    if (outcome.kind === "not_found") throw errors.notFound("Discrepancy");

    if (outcome.kind === "already" || outcome.kind === "race") {
      // Idempotent: the first resolution's note and author stand.
      return ok({
        discrepancy: { id: outcome.row.public_id, state: outcome.row.state },
        changed: false,
        detail: "This discrepancy has already been resolved.",
      });
    }

    auditFromRequest(context, {
      action: "discrepancy.resolved",
      actorType: "platform_staff",
      actorId: `platform_staff:${staff.staffId}`,
      actorLabel: staff.email,
      businessId: outcome.row.business_id,
      targetType: "payment_discrepancy",
      targetId: outcome.row.public_id,
      before: { state: "open", kind: outcome.row.kind },
      after: { state: body.state, note: body.note },
    });

    return ok({
      discrepancy: { id: outcome.row.public_id, state: body.state },
      changed: true,
      detail:
        "Recorded. No financial figure was altered: the expected and actual amounts remain as " +
        "they were observed, and any correction is a compensating ledger entry.",
    });
  },
};

export const resolveInflowSchema = resolutionSchema.extend({
  /**
   * Optionally record which merchant the money turned out to belong to.
   *
   * This is ATTRIBUTION, not crediting. Recording that an inflow belonged to a
   * merchant does not credit them — that would require a verified provider transaction
   * and a ledger posting, which this endpoint deliberately cannot perform. The field
   * exists so the investigation's conclusion is not lost.
   */
  merchantId: z.string().trim().max(64).optional(),
});

export const adminResolveInflowRoute: RouteDefinition<RequestContext> = {
  method: "POST",
  path: "/v1/admin/reconciliation/unattributed/:inflowId/resolve",
  permission: null,
  staffPermission: "admin:reconciliation:write",
  async handler(context) {
    const staff = requireStaffActor(context);
    const body = resolveInflowSchema.parse(context.body);
    const inflowId = context.params.inflowId;
    if (!inflowId) throw errors.validation("An inflow id is required.");

    const outcome = await context.deps.db.withService(async ({ tx }) => {
      const existing = (
        await tx.execute(sql`
          SELECT id, public_id, state::text AS state, amount_minor, currency, reason
            FROM collect.unattributed_inflows
           WHERE public_id = ${inflowId}
           LIMIT 1
        `)
      ) as unknown as {
        rows: {
          id: number;
          public_id: string;
          state: string;
          amount_minor: string | number;
          currency: string;
          reason: string;
        }[];
      };

      const row = existing.rows[0];
      if (!row) return { kind: "not_found" as const };
      if (row.state !== "open") return { kind: "already" as const, row };

      let resolvedBusinessId: number | null = null;
      if (body.merchantId) {
        const merchant = (
          await tx.execute(sql`
            SELECT id FROM collect.businesses WHERE public_id = ${body.merchantId} LIMIT 1
          `)
        ) as unknown as { rows: { id: number }[] };
        const found = merchant.rows[0];
        // Refused rather than silently dropped: an operator who names a merchant is
        // recording a conclusion, and losing it would make the note misleading.
        if (!found) return { kind: "unknown_merchant" as const };
        resolvedBusinessId = found.id;
      }

      const updated = await tx.execute(sql`
        UPDATE collect.unattributed_inflows
           SET state               = ${body.state}::collect.unattributed_state,
               resolution_note     = ${body.note},
               resolved_by         = ${`platform_staff:${staff.staffId}`},
               resolved_at         = now(),
               resolved_business_id = ${resolvedBusinessId}
         WHERE id = ${row.id} AND state = 'open'
         RETURNING public_id, state::text AS state
      `);

      const after = (updated as unknown as { rows: Record<string, unknown>[] }).rows[0];
      return after
        ? { kind: "resolved" as const, row, resolvedBusinessId }
        : { kind: "race" as const, row };
    });

    if (outcome.kind === "not_found") throw errors.notFound("Unattributed inflow");
    if (outcome.kind === "unknown_merchant") throw errors.notFound("Merchant");

    if (outcome.kind === "already" || outcome.kind === "race") {
      return ok({
        inflow: { id: outcome.row.public_id, state: outcome.row.state },
        changed: false,
        detail: "This inflow has already been resolved.",
      });
    }

    auditFromRequest(context, {
      action: "unattributed_inflow.resolved",
      actorType: "platform_staff",
      actorId: `platform_staff:${staff.staffId}`,
      actorLabel: staff.email,
      businessId: outcome.resolvedBusinessId ?? undefined,
      targetType: "unattributed_inflow",
      targetId: outcome.row.public_id,
      before: { state: "open", reason: outcome.row.reason },
      after: {
        state: body.state,
        note: body.note,
        attributedMerchant: body.merchantId ?? null,
      },
    });

    return ok({
      inflow: { id: outcome.row.public_id, state: body.state },
      changed: true,
      detail:
        "Recorded. Attribution is not a credit: crediting a merchant requires a verified " +
        "provider transaction and a ledger posting, which this action does not perform.",
    });
  },
};

/**
 * Retrying a delivery is keyed on the EVENT and the ENDPOINT, not on a delivery row.
 *
 * `webhook_deliveries` has no `public_id` — it is an attempt log, not an addressable
 * resource — and exposing its internal integer id would both break the convention that
 * API identifiers are opaque and invite an operator to treat one attempt as the thing
 * being retried. What is actually being retried is "this event, to this endpoint",
 * which is exactly the pair the delivery list already returns.
 */
export const retryDeliverySchema = z
  .object({ endpointId: z.string().trim().min(1).max(64) })
  .strict();

export const adminRetryDeliveryRoute: RouteDefinition<RequestContext> = {
  method: "POST",
  path: "/v1/admin/webhooks/events/:eventId/retry",
  permission: null,
  staffPermission: "admin:webhooks:retry",
  async handler(context) {
    const staff = requireStaffActor(context);
    const body = retryDeliverySchema.parse(context.body);
    const eventId = context.params.eventId;
    if (!eventId) throw errors.validation("An event id is required.");

    /*
     * WHY THIS CANNOT DUPLICATE A FINANCIAL EFFECT, which the requirement asks for
     * explicitly.
     *
     * A retry does not re-run the payment. It queues another ATTEMPT at delivering an
     * event that already exists, and `webhook_events` is append-only by database
     * trigger — so the payload cannot be altered and the merchant receives
     * byte-identical content. The dispatcher signs and sends it; nothing on that path
     * touches a transaction, a ledger entry or a balance.
     *
     * The idempotency that matters is therefore about not queueing two attempts: a
     * second pending row for the same (event, endpoint) would be delivered twice. That
     * is refused below, which also makes a double-click a no-op.
     */
    const outcome = await context.deps.db.withService(async ({ tx }) => {
      const found = (
        await tx.execute(sql`
          SELECT e.id AS event_id, e.public_id AS event_public_id, e.event_type,
                 e.business_id, e.environment::text AS environment,
                 ep.id AS endpoint_id, ep.public_id AS endpoint_public_id, ep.url,
                 ep.is_active, ep.disabled_at, ep.business_id AS endpoint_business_id
            FROM collect.webhook_events e
            JOIN collect.webhook_endpoints ep ON ep.public_id = ${body.endpointId}
           WHERE e.public_id = ${eventId}
           LIMIT 1
        `)
      ) as unknown as {
        rows: {
          event_id: number;
          event_public_id: string;
          event_type: string;
          business_id: number;
          environment: string;
          endpoint_id: number;
          endpoint_public_id: string;
          url: string;
          is_active: boolean;
          disabled_at: string | null;
          endpoint_business_id: number;
        }[];
      };

      const row = found.rows[0];
      if (!row) return { kind: "not_found" as const };

      /*
       * THE ENDPOINT MUST BELONG TO THE SAME MERCHANT AS THE EVENT.
       *
       * Without this check, an operator — or anyone who could reach this endpoint —
       * could name any endpoint id alongside any event id and have one merchant's
       * payment notification delivered to another merchant's URL. The join above
       * matches them independently, so the relationship has to be asserted rather than
       * assumed. This is the cross-merchant leak this action would otherwise create.
       */
      if (row.endpoint_business_id !== row.business_id) {
        return { kind: "endpoint_mismatch" as const };
      }

      /*
       * An inactive or auto-disabled endpoint is not retried.
       *
       * The dispatcher retires pending rows for an inactive endpoint, so a retry would
       * be queued and immediately discarded — the operator would see "retry queued"
       * and nothing would ever arrive. Silently re-enabling the endpoint to make it
       * work would undo a protection that fired for a reason (15 consecutive
       * failures). Refused with an explanation instead.
       */
      if (!row.is_active || row.disabled_at !== null) {
        return { kind: "endpoint_disabled" as const, row };
      }

      const attempts = (
        await tx.execute(sql`
          SELECT status::text AS status, attempt_no
            FROM collect.webhook_deliveries
           WHERE webhook_event_id = ${row.event_id}
             AND webhook_endpoint_id = ${row.endpoint_id}
           ORDER BY attempt_no DESC
        `)
      ) as unknown as { rows: { status: string; attempt_no: number }[] };

      if (attempts.rows.length === 0) return { kind: "no_attempts" as const, row };
      if (attempts.rows.some((a) => a.status === "pending")) {
        return { kind: "already_pending" as const, row };
      }
      if (attempts.rows.some((a) => a.status === "succeeded")) {
        return { kind: "already_delivered" as const, row };
      }

      /*
       * The next attempt number comes from the HIGHEST existing one. Deriving it from
       * the attempt being retried would collide with the unique
       * (event, endpoint, attempt_no) index as soon as later attempts existed.
       */
      const attemptNo = Number(attempts.rows[0]!.attempt_no) + 1;

      await tx.execute(sql`
        INSERT INTO collect.webhook_deliveries
          (business_id, environment, webhook_event_id, webhook_endpoint_id,
           attempt_no, status, next_retry_at, created_at)
        VALUES (
          ${row.business_id}, ${row.environment}::collect.environment,
          ${row.event_id}, ${row.endpoint_id}, ${attemptNo},
          'pending', now(), now()
        )
      `);

      return { kind: "queued" as const, row, attemptNo };
    });

    if (outcome.kind === "not_found") throw errors.notFound("Webhook event or endpoint");

    if (outcome.kind === "endpoint_mismatch") {
      throw errors.validation(
        "That endpoint belongs to a different merchant than the event. A payment notification " +
          "may only be delivered to the endpoint of the merchant it concerns.",
      );
    }

    if (outcome.kind === "endpoint_disabled") {
      throw errors.conflict(
        "This merchant's endpoint is disabled, so a retry would be queued and discarded. " +
          "Re-enabling it is the merchant's action, not a side effect of a retry.",
      );
    }

    if (outcome.kind === "no_attempts") {
      throw errors.conflict(
        "This event has never been queued for that endpoint, so there is nothing to retry.",
      );
    }

    if (outcome.kind === "already_pending") {
      return ok({
        event: { id: eventId },
        changed: false,
        detail: "An attempt is already queued for this event and endpoint.",
      });
    }

    if (outcome.kind === "already_delivered") {
      return ok({
        event: { id: eventId },
        changed: false,
        detail: "This event was already delivered successfully to this endpoint.",
      });
    }

    auditFromRequest(context, {
      action: "webhook.delivery_retried",
      actorType: "platform_staff",
      actorId: `platform_staff:${staff.staffId}`,
      actorLabel: staff.email,
      businessId: outcome.row.business_id,
      targetType: "webhook_event",
      targetId: outcome.row.event_public_id,
      after: {
        queuedAttemptNo: outcome.attemptNo,
        eventType: outcome.row.event_type,
        endpoint: outcome.row.endpoint_public_id,
      },
    });

    return ok({
      event: { id: outcome.row.event_public_id, eventType: outcome.row.event_type },
      endpoint: { id: outcome.row.endpoint_public_id },
      attemptNo: outcome.attemptNo,
      changed: true,
      detail:
        "A new attempt is queued for the dispatcher. The event payload is unchanged — " +
        "webhook_events is append-only — so the merchant receives identical content.",
    });
  },
};

export const operationsActionRoutes = [
  adminResolveDiscrepancyRoute,
  adminResolveInflowRoute,
  adminRetryDeliveryRoute,
] as const;
