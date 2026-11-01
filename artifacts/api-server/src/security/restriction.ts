import { sql } from "drizzle-orm";

import { db } from "../db.js";
import { LimitExceededError, lockUserSpend } from "../limits.js";
import { logSecurityEvent } from "../securityTelemetry.js";
import {
  FREEZE_REASON_FOR,
  parseRestriction,
  spendRejectionFor,
  type RestrictionKind,
} from "./policy.js";

/*
 * The shared security-restriction engine behind the Duress PIN and the Emergency Lock.
 *
 * ## Races
 *
 * Activation takes `pg_advisory_xact_lock(hashtext('spend:' || user_id))`, the SAME lock every debit
 * already takes inside its own transaction (limits.lockUserSpend, via assertSpendWithinLimits and the
 * checks below). So for any debit there are only two orders: it committed before the restriction (it
 * was in flight before the PIN was entered), or it runs after and sees the restriction and refuses.
 * There is no window in which both commit.
 *
 * ## Removal
 *
 * `liftSecurityRestrictionTx` is the only code that clears the restriction, and only recovery calls
 * it, after verifying the recovery request inside the same transaction. Nothing expires it.
 */

type Exec = { execute: (q: any) => Promise<any> };
const rowsOf = (r: any): any[] => (r?.rows ?? r ?? []) as any[];

export interface IncidentActor {
  type: "CUSTOMER" | "STAFF" | "SYSTEM";
  id?: string | null;
  name?: string | null;
}

export async function recordIncidentEvent(
  exec: Exec,
  e: {
    userId: string;
    event: string;
    actor: IncidentActor;
    incidentId?: number | null;
    recoveryRequestId?: string | null;
    ip?: string | null;
    details?: Record<string, unknown>;
  },
): Promise<void> {
  await exec.execute(sql`
    INSERT INTO security_incident_events (user_id, incident_id, recovery_request_id, event, actor_type, actor_id, actor_name, ip, details)
    VALUES (${e.userId}, ${e.incidentId ?? null}, ${e.recoveryRequestId ?? null}, ${e.event}, ${e.actor.type},
            ${e.actor.id ?? null}, ${e.actor.name ?? null}, ${e.ip ?? null}, ${JSON.stringify(e.details ?? {})}::jsonb)
  `);
}

/** The restriction on a customer, or null. Plain read: for pre-flight checks and UI state. */
export async function readSecurityRestriction(exec: Exec, userId: string): Promise<RestrictionKind | null> {
  const r = rowsOf(await exec.execute(sql`SELECT security_restriction FROM users WHERE id = ${userId}`));
  return parseRestriction(r[0]?.security_restriction);
}

/**
 * BINDING check, inside a debit transaction. Takes the spend lock so it cannot interleave with an
 * activation, then reads. Keyed by user or by wallet (most debit sites only know the wallet).
 */
export async function securityRestrictionTx(
  tx: Exec,
  ref: { userId?: string | null; walletId?: number | null },
): Promise<RestrictionKind | null> {
  let userId = ref.userId ?? null;
  if (!userId && ref.walletId != null) {
    const w = rowsOf(await tx.execute(sql`SELECT user_id FROM wallets WHERE id = ${ref.walletId}`));
    userId = w[0]?.user_id ? String(w[0].user_id) : null;
  }
  if (!userId) return null;
  await lockUserSpend(tx, userId);
  return readSecurityRestriction(tx, userId);
}

export async function assertNoSecurityRestrictionTx(
  tx: Exec,
  ref: { userId?: string | null; walletId?: number | null },
): Promise<void> {
  const kind = await securityRestrictionTx(tx, ref);
  if (kind) throw new LimitExceededError(spendRejectionFor(kind) as any);
}

export interface ActivationResult {
  incidentId: number;
  alreadyActive: boolean;
  effective: RestrictionKind;
}

export interface ActivationContext {
  via: string;
  actor: IncidentActor;
  ip?: string | null;
  deviceId?: string | null;
  userAgent?: string | null;
}

/**
 * Turn the restriction on. Idempotent per kind: a second activation of an already-active kind adds an
 * event to the trail and does nothing else. Never moves money, never contacts the customer.
 */
export async function activateSecurityRestriction(
  userId: string,
  kind: RestrictionKind,
  ctx: ActivationContext,
): Promise<ActivationResult> {
  const result = await db.transaction(async (tx) => {
    await lockUserSpend(tx, userId);
    const cur = rowsOf(await tx.execute(sql`SELECT security_restriction FROM users WHERE id = ${userId} FOR UPDATE`));
    if (!cur[0]) throw new Error("Customer not found");
    const current = parseRestriction(cur[0].security_restriction);

    const existing = rowsOf(await tx.execute(sql`
      SELECT id FROM security_incidents WHERE user_id = ${userId} AND kind = ${kind} AND status = 'ACTIVE'
    `))[0];

    let incidentId: number;
    let alreadyActive = false;
    if (existing) {
      incidentId = Number(existing.id);
      alreadyActive = true;
    } else {
      const userAgent = ctx.userAgent ? ctx.userAgent.slice(0, 300) : null;
      const ins = rowsOf(await tx.execute(sql`
        INSERT INTO security_incidents (user_id, kind, activated_via, activated_ip, activated_device_id, activated_user_agent)
        VALUES (${userId}, ${kind}, ${ctx.via}, ${ctx.ip ?? null}, ${ctx.deviceId ?? null}, ${userAgent})
        RETURNING id
      `));
      incidentId = Number(ins[0].id);
    }

    const effective: RestrictionKind = current === "EMERGENCY_LOCK" || kind === "EMERGENCY_LOCK" ? "EMERGENCY_LOCK" : "DURESS";
    await tx.execute(sql`
      UPDATE users SET security_restriction = ${effective},
                       security_restricted_at = COALESCE(security_restricted_at, now())
       WHERE id = ${userId}
    `);
    // A duress-frozen card is shown to the customer as if it were active (silent). Once the account is
    // explicitly locked there is nothing to hide, so those cards become ordinary security freezes.
    if (effective === "EMERGENCY_LOCK") {
      await tx.execute(sql`
        UPDATE virtual_cards SET freeze_reason = ${FREEZE_REASON_FOR.EMERGENCY_LOCK}
         WHERE user_id = ${userId} AND freeze_reason = ${FREEZE_REASON_FOR.DURESS}
      `);
    }
    await recordIncidentEvent(tx, {
      userId,
      incidentId,
      event: alreadyActive ? "ACTIVATION_REPEATED" : "ACTIVATED",
      actor: ctx.actor,
      ip: ctx.ip,
      details: { kind, via: ctx.via, effective, deviceId: ctx.deviceId ?? null },
    });
    return { incidentId, alreadyActive, effective };
  });

  if (!result.alreadyActive) {
    await afterActivation(userId, kind, result.incidentId, ctx).catch((err) => {
      console.error(`[SecurityRestriction] post-activation steps failed for ${userId}: ${err?.message ?? err}`);
    });
  }
  return result;
}

/*
 * After the restriction has committed (so money-out is already refused): freeze the cards at the
 * issuer, and for an Emergency Lock end every session. Card spending is authorised by the issuer
 * against the card's own balance and never reaches PulsePay's debit path (Swerv's card.authorization
 * webhook is informational), so the freeze is the only thing that stops a card being used.
 */
async function afterActivation(
  userId: string,
  kind: RestrictionKind,
  incidentId: number,
  ctx: ActivationContext,
): Promise<void> {
  let frozen = 0;
  let unconfirmed = 0;
  try {
    const lifecycle = await import("../cards/lifecycle.js");
    const results = await lifecycle.freezeAllCardsForUser({
      userId,
      actorType: "SYSTEM",
      actorId: "security-restriction",
      reason: FREEZE_REASON_FOR[kind] as any,
      note: kind === "DURESS" ? "Security restriction" : "Emergency lock by customer",
      ipAddress: ctx.ip ?? null,
    });
    frozen = results.length;
    unconfirmed = results.filter((r: any) => !r.ok).length;
  } catch (err: any) {
    console.error(`[SecurityRestriction] card freeze failed for ${userId}: ${err?.message ?? err}`);
    unconfirmed = -1;
  }

  let sessionsRevoked = false;
  if (kind === "EMERGENCY_LOCK") {
    sessionsRevoked = await revokeAllAccess(userId, ctx.ip ?? null);
  }

  await db.execute(sql`
    UPDATE security_incidents SET cards_frozen = ${frozen}, cards_freeze_unconfirmed = ${Math.max(0, unconfirmed)},
           sessions_revoked = ${sessionsRevoked}
     WHERE id = ${incidentId}
  `);
  await recordIncidentEvent(db, {
    userId,
    incidentId,
    event: "PROTECTIONS_APPLIED",
    actor: { type: "SYSTEM", id: "security-restriction" },
    details: { cardsFrozen: frozen, cardsFreezeUnconfirmed: unconfirmed, sessionsRevoked },
  });

  // Internal record and the internal security alert channel only (securityTelemetry emails the
  // internal alert address, never the customer).
  await logSecurityEvent("security_restriction_activated", {
    userId,
    ipAddress: ctx.ip ?? null,
    severity: "critical",
    details: `Security restriction ${kind} activated via ${ctx.via} (incident #${incidentId}); ` +
      `${frozen} card(s) frozen${unconfirmed > 0 ? `, ${unconfirmed} awaiting issuer confirmation` : ""}` +
      `${unconfirmed === -1 ? ", CARD FREEZE FAILED" : ""}${sessionsRevoked ? "; all sessions ended" : ""}.`,
  }).catch(() => {});
}

/**
 * End every way in: sessions, refresh tokens, biometric sign-in and payment approval, passkeys,
 * request signing. Then put the account in PENDING_REACTIVATION, so ANY device (known or not) must
 * pass the new-device email code before it gets a session again (localAuth login → initiateReactivation).
 */
export async function revokeAllAccess(userId: string, ip: string | null): Promise<boolean> {
  let ok = true;
  const step = async (label: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (err: any) {
      ok = false;
      console.error(`[SecurityRestriction] revokeAllAccess ${label} failed for ${userId}: ${err?.message ?? err}`);
    }
  };
  await step("device state", () =>
    db.execute(sql`
      UPDATE users SET bound_device_id = NULL, account_state = 'PENDING_REACTIVATION',
             reactivation_otp = NULL, reactivation_otp_expires_at = NULL, known_device_hashes = '[]'
       WHERE id = ${userId}
    `),
  );
  await step("sessions", async () => {
    const { revokeSessionsForSecurityAction } = await import("../transferHold.js");
    await revokeSessionsForSecurityAction(userId, { ip, details: "Emergency lock: every session ended" });
  });
  await step("refresh tokens", async () => {
    const { revokeAllFamiliesForUser } = await import("../refreshTokenStore.js");
    await revokeAllFamiliesForUser(userId, "emergency_lock");
  });
  await step("biometric sign-in", async () => (await import("../biometricAuth.js")).revokeBiometricToken(userId));
  await step("biometric payments", async () => (await import("../biometricPin.js")).revokeTxnBiometricToken(userId));
  await step("passkey", async () => (await import("../webauthn.js")).revokeWebauthnCredential(userId));
  await step("request signing", async () => (await import("../requestSigning.js")).revokeSigningSecret(userId));
  return ok;
}

/**
 * Clear the restriction. ONLY for security/recovery.ts, which has already verified the recovery
 * request (identity proofs and, for assisted recovery, two distinct approvers) inside this `tx`.
 */
export async function liftSecurityRestrictionTx(
  tx: Exec,
  args:
    | { userId: string; recoveryRequestId: string; actor: IncidentActor; ip?: string | null; ownerEndsDuress?: false }
    /**
     * The account holder removes their duress PIN with the REAL transaction PIN and the password
     * (security/routes.ts): duress mode ends with it. Only a DURESS restriction is lifted this way,
     * never an Emergency Lock, and the transaction PIN stays valid (whoever forced the duress PIN
     * was given the duress PIN, not the real one).
     */
    | { userId: string; recoveryRequestId?: null; actor: IncidentActor; ip?: string | null; ownerEndsDuress: true },
): Promise<{ incidents: Array<{ id: number; kind: RestrictionKind }> }> {
  await lockUserSpend(tx, args.userId);
  const owner = args.ownerEndsDuress === true;
  if (owner && (await securityRestrictionTx(tx, { userId: args.userId })) !== "DURESS") return { incidents: [] };
  const requestId = owner ? null : args.recoveryRequestId;
  const recovered = await tx.execute(sql`
    UPDATE security_incidents SET status = 'RECOVERED', recovered_at = now(), recovery_request_id = ${requestId}::uuid
     WHERE user_id = ${args.userId} AND status = 'ACTIVE' ${owner ? sql`AND kind = 'DURESS'` : sql``}
    RETURNING id, kind
  `);
  const incidents = rowsOf(recovered).map((r) => ({ id: Number(r.id), kind: parseRestriction(r.kind)! }));
  // After recovery the PIN may be known to whoever caused the incident, so a new one must be set
  // (with the account password) before money moves again; setting it starts the 12-hour transfer
  // hold. Not when the owner ends duress themselves with the real PIN (see above).
  await tx.execute(sql`
    UPDATE users SET security_restriction = NULL, security_restricted_at = NULL,
           forces_pin_reset = CASE WHEN ${owner} = false AND transfer_pin_hash IS NOT NULL THEN true ELSE forces_pin_reset END
     WHERE id = ${args.userId}
  `);
  await recordIncidentEvent(tx, {
    userId: args.userId,
    recoveryRequestId: requestId,
    event: "RESTRICTION_LIFTED",
    actor: args.actor,
    ip: args.ip,
    details: { incidents, ...(owner ? { via: "duress-pin:remove" } : {}) },
  });
  return { incidents };
}

/** After a lift has committed: unfreeze only the cards the restriction itself froze. */
export async function unfreezeSecurityFrozenCards(userId: string): Promise<{ unfrozen: number; failed: number }> {
  const lifecycle = await import("../cards/lifecycle.js");
  const cards = rowsOf(await db.execute(sql`
    SELECT card_id FROM virtual_cards
     WHERE user_id = ${userId} AND freeze_reason IN (${FREEZE_REASON_FOR.DURESS}, ${FREEZE_REASON_FOR.EMERGENCY_LOCK})
       AND status IN ('frozen', 'freeze_pending')
  `));
  let unfrozen = 0;
  let failed = 0;
  for (const c of cards) {
    try {
      await lifecycle.transition({
        cardId: String(c.card_id),
        action: "UNFREEZE",
        actorType: "SYSTEM",
        actorId: "security-recovery",
        overridePolicy: true,
      } as any);
      unfrozen += 1;
    } catch (err: any) {
      failed += 1;
      console.error(`[SecurityRestriction] unfreeze ${c.card_id} after recovery failed: ${err?.message ?? err}`);
    }
  }
  return { unfrozen, failed };
}
