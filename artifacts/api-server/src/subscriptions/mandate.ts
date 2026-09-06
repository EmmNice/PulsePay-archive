/**
 * The mandate — why a background job is allowed to take a customer's money.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * A recurring debit runs with nobody present. There is no session, no request, no PIN entry and
 * nothing to prompt — so the authority has to have been captured once, up front, and recorded in
 * a form the scheduler can act on months later.
 *
 * ## What was there before
 *
 * Nothing. The authority was implicit: a row existed, therefore the engine debited it, forever,
 * until `is_active` went false. And `POST /api/subscriptions` — which takes a real first payment
 * of up to ₦1,000,000 — had no PIN gate at all, making it the only customer-initiated debit route
 * of that size in the app without one. Establishing standing authority over a wallet required
 * strictly less proof than spending ₦50 of airtime.
 *
 * ## Why a RECORD and not a stored token
 *
 * The brief asked for "authorization tokens stored securely so background cron jobs can process
 * scheduled debits without requiring manual PIN entry each cycle". The goal is right; a token is
 * the wrong shape for it, and this is the one design decision here worth being explicit about.
 *
 * A stored, replayable authorisation token would be a bearer credential for someone else's
 * wallet: long-lived by definition, sitting in a table, and useful to anyone who reads it. It
 * would also be pointless. A token authenticates a caller to a verifier — but the cron IS the
 * verifier. It runs below Express with no request to attach a credential to and nothing to
 * present it to; it would be checking a token it had itself just read out of the same row it is
 * about to debit, which proves nothing.
 *
 * What the scheduler actually needs is two facts:
 *
 *   1. that consent was given — WHEN, and by satisfying WHAT (PIN, biometric, passkey);
 *   2. a CEILING it must not exceed.
 *
 * Both are data. Neither is a secret, so there is nothing to leak, encrypt or rotate, and the
 * properties the brief wanted are all present: authorised once with a PIN or biometric, replayed
 * without one, and fully auditable afterwards. This is how a direct-debit mandate works, and the
 * ceiling is the part that makes the brief's OTHER requirement — re-pricing from the live
 * catalogue at execution time — safe to implement at all.
 */

/**
 * Which authorisation the customer actually satisfied.
 *
 * Read from the request body rather than from `requirePinForDebit`, which reports only pass or
 * fail. The precedence mirrors `checkPinForDebit`'s own: it returns early on a WebAuthn grant,
 * then a biometric one, and falls through to comparing the PIN — so a request carrying more than
 * one is recorded as whichever the gate would have accepted first.
 *
 * This matters in a dispute. "Authorised with Face ID on their enrolled device" and "someone
 * typed the PIN" are different claims, and the mandate is the only place that distinction is
 * kept — the nonce is single-use and gone by the time the handler runs.
 */
export type AuthorisationMethod = "pin" | "biometric" | "webauthn";

export function authorisationMethodOf(req: unknown): AuthorisationMethod {
  const body = (req as { body?: Record<string, unknown> } | undefined)?.body ?? {};
  if (typeof body.webauthnAuthorization === "string" && body.webauthnAuthorization) return "webauthn";
  if (typeof body.biometricAuthorization === "string" && body.biometricAuthorization) return "biometric";
  /*
   * Defaults to `pin`, not to null or "unknown". The route this is called from sits behind
   * `requirePinForDebit`, so reaching the handler at all means one of the three was satisfied; if
   * neither nonce is present it was the PIN. Recording "unknown" for the ordinary case would make
   * the column useless precisely when it is most often needed.
   */
  return "pin";
}

/**
 * Minimum headroom over the authorised amount, in naira.
 *
 * Sized to clear the admin convenience fee — currently up to ₦200 on utility bills — because the
 * fee is applied at execution time and a ceiling that excluded it would suspend every fee-bearing
 * subscription on its first automated cycle.
 */
export const MANDATE_MIN_HEADROOM_NGN = 300;

/** Proportional headroom for provider tariff movement. */
export const MANDATE_HEADROOM_RATE = 0.1;

/**
 * The most this mandate may debit in one cycle.
 *
 * ## Why there is headroom at all
 *
 * A ceiling set exactly equal to the authorised amount would defeat the brief's own requirement
 * to re-price from the live catalogue: the first time a provider moved a tariff by ₦1, or the
 * first time the convenience fee applied, the charge would exceed the mandate and the
 * subscription would suspend. Every customer would be asked to re-authorise over rounding.
 *
 * ## Why it is bounded rather than open
 *
 * The opposite failure is worse and is the one this whole mechanism exists to prevent: without a
 * ceiling, "re-fetch the live price" means a background job debits whatever a third-party
 * catalogue happens to return, with no upper bound the customer ever agreed to. A provider
 * pricing error, a corrupted catalogue response or a units mix-up becomes a debit.
 *
 * So: the greater of 10% and ₦300. Enough to absorb a tariff change and the fee; nowhere near
 * enough to matter if a price is returned wrong by an order of magnitude.
 */
export function authorisedCeilingFor(amount: number): number {
  const headroom = Math.max(amount * MANDATE_HEADROOM_RATE, MANDATE_MIN_HEADROOM_NGN);
  // Two decimals: this is written to a numeric(12,2) column and compared against money.
  return Math.round((amount + headroom) * 100) / 100;
}

export interface MandateCheck {
  /** Whether this charge is within what the customer authorised. */
  ok: boolean;
  /** The ceiling applied, or null when the row predates mandates. */
  ceiling: number | null;
  /** Customer-facing reason, when refused. */
  reason?: string;
}

/**
 * May this cycle be charged at `amount`?
 *
 * ## The grandfathering rule
 *
 * `authorisedMaxAmount` is null on every subscription created before mandates existed. Those rows
 * are NOT refused — that would break live customers' standing orders for a schema change they had
 * no part in. They are instead pinned to the amount already stored on them: billing continues
 * exactly as it did, but they may never be re-priced UPWARD, because no ceiling was ever consented
 * to and inventing one would be manufacturing consent.
 *
 * That asymmetry is deliberate. A price that has FALLEN can always be charged: debiting less than
 * the customer authorised needs no further permission.
 */
export function checkMandate(opts: {
  amount: number;
  storedAmount: number;
  authorisedMaxAmount: string | number | null | undefined;
}): MandateCheck {
  const { amount, storedAmount } = opts;

  const raw = opts.authorisedMaxAmount;
  const ceiling =
    raw === null || raw === undefined || raw === ""
      ? null
      : typeof raw === "number"
        ? raw
        : Number.parseFloat(raw);

  // A charge at or below what is already on the row is always in scope.
  if (Number.isFinite(storedAmount) && amount <= storedAmount) return { ok: true, ceiling };

  if (ceiling === null || !Number.isFinite(ceiling)) {
    return {
      ok: false,
      ceiling: null,
      reason:
        "The price for this subscription has gone up. Please confirm the new amount to keep it running.",
    };
  }

  if (amount > ceiling) {
    return {
      ok: false,
      ceiling,
      reason:
        "The price for this subscription has risen beyond the amount you authorised. " +
        "Please confirm the new amount to keep it running.",
    };
  }

  return { ok: true, ceiling };
}
