export type AuthorisationMethod = "pin" | "biometric" | "webauthn";

export function authorisationMethodOf(req: unknown): AuthorisationMethod {
  const body = (req as { body?: Record<string, unknown> } | undefined)?.body ?? {};
  if (typeof body.webauthnAuthorization === "string" && body.webauthnAuthorization) return "webauthn";
  if (typeof body.biometricAuthorization === "string" && body.biometricAuthorization) return "biometric";
  return "pin";
}

export const MANDATE_MIN_HEADROOM_NGN = 300;

export const MANDATE_HEADROOM_RATE = 0.1;

export function authorisedCeilingFor(amount: number): number {
  const headroom = Math.max(amount * MANDATE_HEADROOM_RATE, MANDATE_MIN_HEADROOM_NGN);
  return Math.round((amount + headroom) * 100) / 100;
}

export interface MandateCheck {
  ok: boolean;
  ceiling: number | null;
  reason?: string;
}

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
