/**
 * ─────────────────────────────────────────────────────────────────────────────
 * Tier 2 completion when 9PSB's sandbox will not decide.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## What was actually wrong
 *
 * A customer submitted a Tier 2 upgrade on 25 August and was still waiting a week
 * later. Everything on our side worked: the reconciler polled 9PSB hourly and raised
 * `kyc_upgrade_stuck_pending` eighty-one times. 9PSB simply never decided.
 *
 * Measured directly against their sandbox on 1 September:
 *
 *     upgrade_status  -> { data: { message: "Pending", status: "Successful" } }
 *     wallet_enquiry  -> tier "1"
 *
 * So the upgrade had not completed on their side either — it was not a lost webhook.
 * In fact no `account_upgrade` webhook has ever arrived, for anyone, in the history of
 * the `webhook_logs` table.
 *
 * `approvalStatus` — the field 9PSB list in their Postman collection as a bare
 * `"<string>"`, and the only documented candidate for asking the sandbox to complete an
 * upgrade — was tested with eleven values (`APPROVED`, `Approved`, `approved`,
 * `COMPLETED`, `SUCCESSFUL`, `APPROVE`, `ACCEPTED`, `1`, `true`, `Y`, `YES`). Every one
 * returned "Your request is now under review" and left the status `Pending`. A control
 * submission without the field behaved identically. **The field is inert.** Nobody
 * should spend another afternoon on it; that is why the result is recorded here.
 *
 * ## Why this module grants the tier itself
 *
 * Because in the sandbox there is nothing to wait for, and a queue that never drains is
 * indistinguishable from a broken product. Tier 1 already faced exactly this problem and
 * solved it the same way: when no provider can verify the identity, it grants and writes
 * `identity_status = 'SIMULATED'` so the row itself records that no verification
 * happened (routes.ts, the `KYC_MAY_BE_SIMULATED` branch). This is that precedent applied
 * to Tier 2, using the same status value and the same `kyc_simulated_grant` event type.
 *
 * ## Why the gate is the 9PSB host and not NODE_ENV
 *
 * The existing `approvalStatus` guard keys on `isProduction`, and that is the wrong
 * question in both directions:
 *
 *   - This deployment runs `NODE_ENV=production` against `http://102.216.128.75:9090`,
 *     which is 9PSB's SANDBOX. Keying on NODE_ENV refuses a shortcut that is perfectly
 *     safe here, because no real customer exists behind that host.
 *   - Far worse, `NODE_ENV=development` pointed at LIVE 9PSB would PASS that guard. The
 *     check that is supposed to protect real customers does not look at whether real
 *     customers are involved.
 *
 * The decisive fact is which 9PSB we are talking to. `looksLikeSandboxUrl` already
 * encodes it and already knows this host. So: sandbox host required, live host refused
 * outright whatever NODE_ENV says, and an explicit opt-in on top — because a tier that
 * raises balance caps and unlocks a virtual card should never be granted by accident.
 */

import { eq, sql } from "drizzle-orm";
import { users } from "@workspace/db";

import { looksLikeSandboxUrl } from "../env";

/*
 * `db` and `logSecurityEvent` are imported LAZILY, inside the granting function.
 *
 * A top-level `import { db } from "../db"` builds a connection pool at module load and
 * throws without `DATABASE_URL`. That would make `tier2SandboxGate` — a pure function over
 * environment variables, and the most security-sensitive thing in this file — impossible to
 * unit test without standing up Postgres, and it would drag a database dependency into
 * `routes.ts` and the reconciler at import time.
 *
 * This is the same reasoning already recorded in `psb-upgrade-approval.ts`, which had the
 * identical problem and broke two provider-routing suites that legitimately run with no
 * database at all.
 */

/** The tier a 9PSB §6a `wallet_upgrade` is for. */
const TIER2 = 2;

/**
 * Why the sandbox shortcut is or is not available, in words a log reader can act on.
 *
 * Returned rather than logged so the diagnostics route can show it, and so a test can
 * assert the refusal reason instead of only the boolean.
 */
export interface Tier2SandboxGate {
  allowed: boolean;
  reason: string;
}

export function tier2SandboxGate(env: NodeJS.ProcessEnv = process.env): Tier2SandboxGate {
  const baseUrl = String(env.PSB_BASE_URL ?? "").trim();

  if (!baseUrl) {
    return { allowed: false, reason: "PSB_BASE_URL is not set, so the 9PSB host is unknown." };
  }

  /*
   * The load-bearing check. Refused for a host that does not look like a sandbox,
   * regardless of NODE_ENV — this is the hole in the existing approvalStatus guard.
   */
  if (!looksLikeSandboxUrl(baseUrl)) {
    return {
      allowed: false,
      reason:
        `PSB_BASE_URL ("${baseUrl}") is not a recognised sandbox host, so this is treated as ` +
        `LIVE 9PSB. Completing a Tier 2 upgrade without a real review would raise balance caps ` +
        `and unlock a virtual card for a customer whose identity nobody checked.`,
    };
  }

  if (env.PSB_TIER2_SANDBOX_AUTOCOMPLETE !== "true") {
    return {
      allowed: false,
      reason:
        "PSB_TIER2_SANDBOX_AUTOCOMPLETE is not 'true'. The 9PSB sandbox never completes a Tier 2 " +
        "upgrade, so without this every sandbox upgrade stays PENDING forever.",
    };
  }

  return {
    allowed: true,
    reason: `9PSB sandbox host ("${baseUrl}") with PSB_TIER2_SANDBOX_AUTOCOMPLETE=true.`,
  };
}

export interface AutocompleteArgs {
  userId: string;
  accountNumber: string;
  /** Log prefix of the caller, so a line can be traced to submit vs reconcile. */
  tag: string;
  /** Why this ran — recorded in the security event. */
  trigger: "submit" | "reconcile";
}

/**
 * Grant Tier 2 in the sandbox, recording honestly that no provider verified it.
 *
 * Mirrors the approved branch of `applyAccountUpgrade` deliberately — `GREATEST` so a
 * Tier 3 customer can never be demoted, the compliance re-rating so the fraud engine
 * stops seeing "below Tier 2", and the card KYC sync so the issuer's copy matches. A
 * shortcut that skips those leaves a customer nominally upgraded and functionally not.
 *
 * Differences from the webhook path, both intentional:
 *
 *   - `identity_status` is `SIMULATED`, not `VERIFIED`. The row must not claim an
 *     identity check that did not happen; this is the same distinction Tier 1 draws.
 *   - `nin_verified` is set only when the customer actually submitted a NIN. The webhook
 *     path sets it for any ID type, including a passport, which is a separate
 *     inaccuracy worth not copying.
 *
 * Returns whether the tier was granted. Never throws: it runs on a background pass and
 * inside a request handler, and neither should fail because a shortcut did not apply.
 */
export async function autocompleteTier2InSandbox(args: AutocompleteArgs): Promise<boolean> {
  const gate = tier2SandboxGate();
  // Checked before anything is imported, so the refusal path touches no database at all.
  if (!gate.allowed) return false;

  try {
    const { db } = await import("../db");
    const { logSecurityEvent } = await import("../securityTelemetry");

    const [before] = await db
      .select({ kycTier: users.kycTier, kycIdType: users.kycIdType })
      .from(users)
      .where(eq(users.id, args.userId));

    if (!before) return false;
    if ((before.kycTier ?? 0) >= TIER2) {
      // Already there. Clear the marker so the reconciler stops polling them and the
      // admin KYC queue stops showing a customer who has nothing outstanding.
      await db
        .update(users)
        .set({ identityStatus: "SIMULATED", identityPendingSince: null, updatedAt: new Date() })
        .where(eq(users.id, args.userId));
      return false;
    }

    // 9PSB ID type "1" is the NIN. Anything else is a licence, voter's card or passport,
    // none of which verifies a NIN.
    const submittedNin = String(before.kycIdType ?? "") === "1";

    const [updated] = await db
      .update(users)
      .set({
        kycTier: sql`GREATEST(${users.kycTier}, ${TIER2})`,
        identityStatus: "SIMULATED",
        identityPendingSince: null,
        kycRejectionReason: null,
        ...(submittedNin ? { ninVerified: true } : {}),
        updatedAt: new Date(),
      })
      .where(eq(users.id, args.userId))
      .returning({ kycTier: users.kycTier });

    console.warn(
      `${args.tag} SANDBOX Tier 2 completion for user ${args.userId} (${args.accountNumber}) — ` +
        `kycTier now ${updated?.kycTier ?? "?"}, identityStatus=SIMULATED. ` +
        `No identity was verified. Trigger: ${args.trigger}. ${gate.reason}`,
    );

    await logSecurityEvent("kyc_simulated_grant", {
      userId: args.userId,
      endpoint: args.trigger === "submit" ? "/api/kyc/nin" : "cron:kyc-upgrade-reconcile",
      details:
        `Tier ${TIER2} granted for account ${args.accountNumber} WITHOUT provider verification. ` +
        `9PSB's sandbox accepts a wallet_upgrade and then reports "Pending" indefinitely — ` +
        `confirmed by direct measurement, and their approvalStatus field was tested with 11 ` +
        `values and is inert — so there is no outcome to wait for. identityStatus is SIMULATED, ` +
        `not VERIFIED, so this row does not claim an identity check that never happened. ` +
        `Enabled by PSB_TIER2_SANDBOX_AUTOCOMPLETE against a sandbox 9PSB host; this cannot ` +
        `happen against live 9PSB. Trigger: ${args.trigger}.`,
    });

    // Same follow-ups as a real approval. Individually non-fatal: a customer has earned
    // the tier, and a downstream provider must not be able to take it back.
    try {
      const { applyComplianceRisk } = await import("../compliance");
      await applyComplianceRisk(args.userId);
    } catch (e: any) {
      console.error(`${args.tag} applyComplianceRisk failed for ${args.userId}:`, e?.message);
    }
    try {
      const { enqueueCardKycSync } = await import("../cards/kycSync");
      await enqueueCardKycSync({
        userId: args.userId,
        tier: TIER2,
        reason: "psb_sandbox_tier2_autocomplete",
      });
    } catch (e: any) {
      console.error(`${args.tag} card KYC sync enqueue failed for ${args.userId}:`, e?.message);
    }

    return true;
  } catch (e: any) {
    console.error(
      `${args.tag} sandbox Tier 2 completion failed for ${args.userId}: ${e?.message ?? e}`,
    );
    return false;
  }
}
