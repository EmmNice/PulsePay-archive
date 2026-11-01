/*
 * The customer security restriction: what it is and how a refusal looks.
 *
 * Two ways in, one restriction:
 *   - DURESS          the customer typed their duress PIN instead of their transaction PIN.
 *                     SILENT: nothing on any screen, in any response or any message may differ
 *                     from an ordinary refusal, because someone may be standing over them.
 *   - EMERGENCY_LOCK  the customer locked the account from Security settings. EXPLICIT: they asked
 *                     for it, and they need to know why money is not moving and how to recover.
 *
 * While either is set, every money-out and sensitive change is refused at the backend (the gate in
 * front of the routes, and again inside every debit transaction). Inbound money is untouched.
 *
 * No imports, on purpose: limits.ts imports this, and the engine imports limits.ts.
 */

export type RestrictionKind = "DURESS" | "EMERGENCY_LOCK";

export function parseRestriction(raw: unknown): RestrictionKind | null {
  return raw === "DURESS" || raw === "EMERGENCY_LOCK" ? raw : null;
}

/** Duress stays silent. Once the customer also emergency-locks, the account is explicitly locked. */
export function isSilent(kind: RestrictionKind | null): boolean {
  return kind === "DURESS";
}

/*
 * The duress cover response is not invented for this feature: it is, byte for byte, the reply the
 * platform already gives when a service is switched off at the kill switch (routes.ts requireService).
 * Customers see that reply in normal operation, so seeing it again tells an onlooker nothing. The app
 * already shows it as a plain "currently unavailable" message (mobile lib/restrictions.ts BLOCKED).
 */
export const DURESS_COVER = {
  status: 503,
  body: { code: "SERVICE_DISABLED", message: "This service is currently unavailable." },
} as const;

export const EMERGENCY_LOCK_MESSAGE =
  "Your account is in emergency lock. Money can still be paid in, but nothing can leave it and " +
  "account changes are paused until you complete account recovery in Settings → Security.";

export const EMERGENCY_LOCK_REFUSAL = {
  status: 403,
  body: { code: "EMERGENCY_LOCK_ACTIVE", message: EMERGENCY_LOCK_MESSAGE },
} as const;

export function refusalFor(kind: RestrictionKind): { status: number; body: { code: string; message: string } } {
  return isSilent(kind)
    ? { status: DURESS_COVER.status, body: { ...DURESS_COVER.body } }
    : { status: EMERGENCY_LOCK_REFUSAL.status, body: { ...EMERGENCY_LOCK_REFUSAL.body } };
}

/** The same refusal in the shape limits.ts throws from inside a debit transaction. */
export function spendRejectionFor(kind: RestrictionKind): {
  code: "SERVICE_DISABLED" | "EMERGENCY_LOCK_ACTIVE";
  message: string;
  limit: number;
} {
  const r = refusalFor(kind);
  return { code: r.body.code as "SERVICE_DISABLED" | "EMERGENCY_LOCK_ACTIVE", message: r.body.message, limit: 0 };
}

/** Card freeze reasons used by the restriction. Neither can be lifted by the customer from the app. */
export const FREEZE_REASON_FOR: Record<RestrictionKind, "SECURITY_DURESS" | "SECURITY_LOCK"> = {
  DURESS: "SECURITY_DURESS",
  EMERGENCY_LOCK: "SECURITY_LOCK",
};

/**
 * When a debit is refused from inside its transaction (a race with activation, or a route the gate
 * does not know), the reply must look exactly like the gate's. Returns the refusal for a
 * restriction rejection code, or null for any other code.
 */
export function refusalForRejectionCode(code: unknown): { status: number; body: { code: string; message: string } } | null {
  if (code === DURESS_COVER.body.code) return refusalFor("DURESS");
  if (code === EMERGENCY_LOCK_REFUSAL.body.code) return refusalFor("EMERGENCY_LOCK");
  return null;
}
