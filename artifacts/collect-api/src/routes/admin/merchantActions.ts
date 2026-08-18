/**
 * Privileged merchant actions.
 *
 * WHY THESE DECLARE NO `idempotency` SCOPE
 *
 * The idempotency middleware stores its record under a tenant — `withTenant(tenant)` —
 * and a staff request deliberately has no tenant. Rather than inventing one, these
 * actions are made NATURALLY idempotent: every one is a guarded state transition, so
 * suspending an already-suspended merchant reports that it was already suspended and
 * changes nothing. That is a better property than a replay cache anyway, because it
 * holds for two operators clicking at once and not merely for one client retrying.
 *
 * A CONSTRAINT THAT SHAPED THE SUSPEND ACTION
 *
 * `businesses` carries `CHECK (live_enabled = false OR onboarding_state = 'approved')`.
 * So a merchant cannot be moved to `suspended` while `live_enabled` is true — the
 * database refuses it. Suspension therefore MUST clear the live flag in the same
 * statement, which is also the correct behaviour: a suspended merchant that kept live
 * access would be suspended in name only. Restoring does not restore live access,
 * because re-enabling production is a separate decision that deserves its own record.
 *
 * WRITES USE `withService`, NOT `withPlatformRead`
 *
 * Deliberately and narrowly. Reads run under a role that cannot write at all; these
 * few functions step up to the role that can, and each one records an audit entry
 * saying what it did. The asymmetry is the design.
 */
import { sql } from "drizzle-orm";
import { z } from "zod";
import { auditFromRequest } from "../../audit/context.js";
import { errors } from "../../http/errors.js";
import { type RequestContext, ok, requireStaffActor } from "../../http/pipeline.js";
import type { RouteDefinition } from "../../http/router.js";

interface MerchantState {
  id: number;
  public_id: string;
  legal_name: string;
  onboarding_state: string;
  risk_tier: string;
  live_enabled: boolean;
  suspended_reason: string | null;
}

/** Read the merchant's current state with the role that will also write it. */
async function loadMerchant(context: RequestContext, publicId: string): Promise<MerchantState> {
  const rows = await context.deps.db.withService(async ({ tx }) => {
    const result = await tx.execute(sql`
      SELECT id, public_id, legal_name, onboarding_state::text AS onboarding_state,
             risk_tier::text AS risk_tier, live_enabled, suspended_reason
        FROM collect.businesses
       WHERE public_id = ${publicId}
       LIMIT 1
    `);
    return (result as unknown as { rows: MerchantState[] }).rows;
  });
  const row = rows[0];
  if (!row) throw errors.notFound("Merchant");
  return row;
}

export const suspendMerchantSchema = z
  .object({
    /** Recorded on the merchant and in the audit trail. Required, and not trivial. */
    reason: z.string().trim().min(10).max(500),
  })
  .strict();

export const adminSuspendMerchantRoute: RouteDefinition<RequestContext> = {
  method: "POST",
  path: "/v1/admin/merchants/:merchantId/suspend",
  permission: null,
  staffPermission: "admin:merchants:write",
  async handler(context) {
    const staff = requireStaffActor(context);
    const body = suspendMerchantSchema.parse(context.body);
    const merchantId = context.params.merchantId;
    if (!merchantId) throw errors.validation("A merchant id is required.");

    const before = await loadMerchant(context, merchantId);

    if (before.onboarding_state === "suspended") {
      // Idempotent: report the existing state rather than rewriting the reason and
      // losing the record of why it was originally suspended.
      return ok({
        merchant: {
          id: before.public_id,
          onboardingState: before.onboarding_state,
          liveEnabled: before.live_enabled,
          suspendedReason: before.suspended_reason,
        },
        changed: false,
        detail: "This merchant is already suspended.",
      });
    }

    const result = await context.deps.db.withService(async ({ tx }) => {
      /*
       * `live_enabled = false` in the same statement, because the CHECK constraint
       * forbids a suspended merchant from holding live access — and because a
       * suspension that left production working would be cosmetic.
       */
      const updated = await tx.execute(sql`
        UPDATE collect.businesses
           SET onboarding_state = 'suspended',
               live_enabled     = false,
               suspended_reason = ${body.reason},
               updated_at       = now()
         WHERE id = ${before.id}
           AND onboarding_state <> 'suspended'
         RETURNING public_id, onboarding_state::text AS onboarding_state, live_enabled,
                   suspended_reason
      `);

      /*
       * End every dashboard session for this merchant, so the suspension takes effect
       * now rather than whenever the current sessions happen to lapse. This is the
       * path that matters when a merchant is suspended for fraud: two hours of
       * remaining idle time is two hours of continued access.
       *
       * Their API keys stop working for production automatically — `verifyApiKey`
       * refuses a production key when `live_enabled` is false — which is why the flag
       * is the real control and the session revocation is the immediate one.
       */
      const revoked = await tx.execute(sql`
        UPDATE collect.business_sessions
           SET revoked_at = now(), revoked_reason = 'merchant_suspended'
         WHERE business_id = ${before.id} AND revoked_at IS NULL
         RETURNING id
      `);

      return {
        row: (updated as unknown as { rows: Record<string, unknown>[] }).rows[0],
        sessionsRevoked: (revoked as unknown as { rows: unknown[] }).rows.length,
      };
    });

    if (!result.row) {
      // Lost a race with another operator. Not an error — re-read and report.
      const after = await loadMerchant(context, merchantId);
      return ok({
        merchant: {
          id: after.public_id,
          onboardingState: after.onboarding_state,
          liveEnabled: after.live_enabled,
          suspendedReason: after.suspended_reason,
        },
        changed: false,
        detail: "This merchant was suspended by another operator.",
      });
    }

    auditFromRequest(context, {
      action: "business.suspended",
      actorType: "platform_staff",
      actorId: `platform_staff:${staff.staffId}`,
      actorLabel: staff.email,
      businessId: before.id,
      targetType: "business",
      targetId: before.public_id,
      before: {
        onboardingState: before.onboarding_state,
        liveEnabled: before.live_enabled,
      },
      after: {
        onboardingState: "suspended",
        liveEnabled: false,
        reason: body.reason,
        sessionsRevoked: result.sessionsRevoked,
      },
    });

    return ok({
      merchant: {
        id: before.public_id,
        onboardingState: "suspended",
        liveEnabled: false,
        suspendedReason: body.reason,
      },
      changed: true,
      sessionsRevoked: result.sessionsRevoked,
    });
  },
};

export const restoreMerchantSchema = z
  .object({ reason: z.string().trim().min(10).max(500) })
  .strict();

export const adminRestoreMerchantRoute: RouteDefinition<RequestContext> = {
  method: "POST",
  path: "/v1/admin/merchants/:merchantId/restore",
  permission: null,
  staffPermission: "admin:merchants:write",
  async handler(context) {
    const staff = requireStaffActor(context);
    const body = restoreMerchantSchema.parse(context.body);
    const merchantId = context.params.merchantId;
    if (!merchantId) throw errors.validation("A merchant id is required.");

    const before = await loadMerchant(context, merchantId);

    if (before.onboarding_state !== "suspended") {
      throw errors.conflict(
        `This merchant is ${before.onboarding_state}, not suspended. Only a suspended merchant ` +
          `can be restored.`,
      );
    }

    await context.deps.db.withService(async ({ tx }) => {
      /*
       * Restored to `approved`, and `live_enabled` deliberately stays FALSE.
       *
       * Lifting a suspension and restoring the ability to take real money are two
       * decisions. Bundling them would mean an operator who wanted to let a merchant
       * back into the dashboard silently reopened production collection, which is the
       * kind of convenience that becomes an incident.
       */
      await tx.execute(sql`
        UPDATE collect.businesses
           SET onboarding_state = 'approved',
               suspended_reason = NULL,
               updated_at       = now()
         WHERE id = ${before.id}
      `);
    });

    auditFromRequest(context, {
      action: "merchant.restored",
      actorType: "platform_staff",
      actorId: `platform_staff:${staff.staffId}`,
      actorLabel: staff.email,
      businessId: before.id,
      targetType: "business",
      targetId: before.public_id,
      before: { onboardingState: "suspended", suspendedReason: before.suspended_reason },
      after: { onboardingState: "approved", liveEnabled: false, reason: body.reason },
    });

    return ok({
      merchant: {
        id: before.public_id,
        onboardingState: "approved",
        liveEnabled: false,
        suspendedReason: null,
      },
      changed: true,
      detail:
        "Suspension lifted. Live access remains disabled — enable it separately once the " +
        "merchant should be able to take real payments again.",
    });
  },
};

export const activateMerchantSchema = z
  .object({ reason: z.string().trim().min(10).max(500) })
  .strict();

export const adminActivateMerchantRoute: RouteDefinition<RequestContext> = {
  method: "POST",
  path: "/v1/admin/merchants/:merchantId/enable_live",
  permission: null,
  staffPermission: "admin:merchants:write",
  async handler(context) {
    const staff = requireStaffActor(context);
    const body = activateMerchantSchema.parse(context.body);
    const merchantId = context.params.merchantId;
    if (!merchantId) throw errors.validation("A merchant id is required.");

    const before = await loadMerchant(context, merchantId);

    if (before.live_enabled) {
      return ok({
        merchant: { id: before.public_id, liveEnabled: true },
        changed: false,
        detail: "Live access is already enabled.",
      });
    }

    /*
     * Refused unless the merchant is approved.
     *
     * Checked here so the operator gets an explanation, and enforced INDEPENDENTLY by
     * the database's `live_requires_approval` CHECK — so even a future code path that
     * forgot this check cannot grant production access to an unverified business. The
     * application check exists for the message, not for the safety.
     */
    if (before.onboarding_state !== "approved") {
      throw errors.conflict(
        `This merchant is ${before.onboarding_state}. Live access requires an approved ` +
          `onboarding state, and the database enforces it independently of this check.`,
      );
    }

    await context.deps.db.withService(async ({ tx }) => {
      await tx.execute(sql`
        UPDATE collect.businesses
           SET live_enabled = true, updated_at = now()
         WHERE id = ${before.id} AND onboarding_state = 'approved'
      `);
    });

    auditFromRequest(context, {
      action: "business.live_enabled",
      actorType: "platform_staff",
      actorId: `platform_staff:${staff.staffId}`,
      actorLabel: staff.email,
      businessId: before.id,
      targetType: "business",
      targetId: before.public_id,
      before: { liveEnabled: false },
      after: { liveEnabled: true, reason: body.reason },
    });

    return ok({ merchant: { id: before.public_id, liveEnabled: true }, changed: true });
  },
};

export const riskTierSchema = z
  .object({
    riskTier: z.enum(["low", "standard", "elevated", "high"]),
    reason: z.string().trim().min(10).max(500),
  })
  .strict();

export const adminSetRiskTierRoute: RouteDefinition<RequestContext> = {
  method: "POST",
  path: "/v1/admin/merchants/:merchantId/risk_tier",
  permission: null,
  staffPermission: "admin:merchants:write",
  async handler(context) {
    const staff = requireStaffActor(context);
    const body = riskTierSchema.parse(context.body);
    const merchantId = context.params.merchantId;
    if (!merchantId) throw errors.validation("A merchant id is required.");

    const before = await loadMerchant(context, merchantId);

    if (before.risk_tier === body.riskTier) {
      return ok({
        merchant: { id: before.public_id, riskTier: before.risk_tier },
        changed: false,
        detail: `Already ${body.riskTier}.`,
      });
    }

    await context.deps.db.withService(async ({ tx }) => {
      await tx.execute(sql`
        UPDATE collect.businesses
           SET risk_tier = ${body.riskTier}::collect.risk_tier, updated_at = now()
         WHERE id = ${before.id}
      `);
    });

    auditFromRequest(context, {
      action: "merchant.risk_tier_changed",
      actorType: "platform_staff",
      actorId: `platform_staff:${staff.staffId}`,
      actorLabel: staff.email,
      businessId: before.id,
      targetType: "business",
      targetId: before.public_id,
      before: { riskTier: before.risk_tier },
      after: { riskTier: body.riskTier, reason: body.reason },
    });

    return ok({
      merchant: { id: before.public_id, riskTier: body.riskTier },
      changed: true,
    });
  },
};

export const verificationReviewSchema = z
  .object({
    decision: z.enum(["approved", "rejected", "more_info_required"]),
    /** Mandatory for a rejection; the merchant is told what to fix. */
    note: z.string().trim().min(10).max(1000),
  })
  .strict();

export const adminReviewVerificationRoute: RouteDefinition<RequestContext> = {
  method: "POST",
  path: "/v1/admin/merchants/:merchantId/verification",
  permission: null,
  // A DIFFERENT permission from the lifecycle actions: compliance reviews KYB, and
  // operations suspends. Neither role should acquire the other's authority by
  // happening to hold "merchants:write".
  staffPermission: "admin:merchants:verify",
  async handler(context) {
    const staff = requireStaffActor(context);
    const body = verificationReviewSchema.parse(context.body);
    const merchantId = context.params.merchantId;
    if (!merchantId) throw errors.validation("A merchant id is required.");

    const before = await loadMerchant(context, merchantId);

    /*
     * A suspended merchant is not a verification question.
     *
     * Allowing a review to move `suspended` → `approved` would give the compliance
     * role a way to lift a suspension without holding `admin:merchants:write`, which
     * is a privilege-escalation path through a legitimate-looking action.
     */
    if (before.onboarding_state === "suspended") {
      throw errors.conflict(
        "This merchant is suspended. Lift the suspension first — a verification review " +
          "cannot restore a suspended merchant.",
      );
    }

    const nextState =
      body.decision === "approved"
        ? "approved"
        : body.decision === "rejected"
          ? "rejected"
          : "more_info_required";

    await context.deps.db.withService(async ({ tx }) => {
      await tx.execute(sql`
        UPDATE collect.businesses
           SET onboarding_state = ${nextState}::collect.onboarding_state,
               approved_at      = ${body.decision === "approved" ? sql`now()` : sql`approved_at`},
               approved_by      = ${
                 body.decision === "approved"
                   ? sql`${`platform_staff:${staff.staffId}`}`
                   : sql`approved_by`
               },
               updated_at       = now()
         WHERE id = ${before.id}
      `);
    });

    auditFromRequest(context, {
      action:
        body.decision === "approved"
          ? "kyb.approved"
          : body.decision === "rejected"
            ? "kyb.rejected"
            : "merchant.verification_reviewed",
      actorType: "platform_staff",
      actorId: `platform_staff:${staff.staffId}`,
      actorLabel: staff.email,
      businessId: before.id,
      targetType: "business",
      targetId: before.public_id,
      before: { onboardingState: before.onboarding_state },
      after: { onboardingState: nextState, note: body.note },
    });

    return ok({
      merchant: { id: before.public_id, onboardingState: nextState },
      changed: true,
      detail:
        body.decision === "approved"
          ? "Approved. Live access is still disabled and must be enabled separately."
          : undefined,
    });
  },
};

export const merchantActionRoutes = [
  adminSuspendMerchantRoute,
  adminRestoreMerchantRoute,
  adminActivateMerchantRoute,
  adminSetRiskTierRoute,
  adminReviewVerificationRoute,
] as const;
