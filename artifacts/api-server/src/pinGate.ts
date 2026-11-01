import { users } from "@workspace/db";
import { eq } from "drizzle-orm";

import { db } from "./db.js";
import { sendEmail, accountLockedEmailHtml } from "./email.js";
import { checkLockout, verifyTransferPin, type PinCallContext } from "./pin.js";
import { getClientIp } from "./securityTelemetry.js";
import { parseRestriction, refusalFor } from "./security/policy.js";
import { consumeTxnBiometricGrant, type TxnBiometricScope } from "./biometricPin.js";
import { consumeWebauthnGrant, type WebauthnScope } from "./webauthn.js";

export interface PinGateRejection {
  status: number;
  body: {
    code: string;
    message: string;
    lockedUntil?: Date;
    isManuallyLocked?: boolean;
    attemptsLeft?: number;
    transfersRestrictedUntil?: Date;
  };
}

export type PinGateOutcome = { ok: true } | ({ ok: false } & PinGateRejection);

export const PIN_GATE_CODES = {
  locked: "ACCOUNT_LOCKED",
  setupRequired: "PIN_SETUP_REQUIRED",
  required: "PIN_REQUIRED",
  wrong: "WRONG_PIN",
} as const;

export interface PinGateOptions {
  biometricAuthorized?: boolean;
  webauthnAuthorized?: boolean;
  /** Where the PIN was entered, for the security record if it turns out to be the duress PIN. */
  ctx?: PinCallContext;
}

/** The PIN call context of a request: route, IP, device header, user agent. */
export function pinContextOf(req: any, via?: string): PinCallContext {
  const deviceId = typeof req?.headers?.["x-device-id"] === "string" ? String(req.headers["x-device-id"]).slice(0, 200) : null;
  return {
    via: via ?? `${req?.method ?? "POST"} ${String(req?.originalUrl ?? req?.path ?? "").split("?")[0]}`,
    ip: req ? getClientIp(req) : null,
    deviceId,
    userAgent: typeof req?.headers?.["user-agent"] === "string" ? String(req.headers["user-agent"]) : null,
  };
}

export async function checkPinForDebit(
  userId: string,
  submittedPin: unknown,
  opts: PinGateOptions = {},
): Promise<PinGateOutcome> {
  /*
   * Security restriction first (Duress PIN / Emergency Lock, src/security/). Before the lockout and
   * before biometric or passkey approval are honoured, so neither can be used to get around it.
   */
  const [restricted] = await db
    .select({ securityRestriction: users.securityRestriction })
    .from(users)
    .where(eq(users.id, userId));
  const restriction = parseRestriction(restricted?.securityRestriction);
  if (restriction) return { ok: false, ...refusalFor(restriction) };

  const lockout = await checkLockout(userId);
  if (lockout.locked) {
    return {
      ok: false,
      status: 403,
      body: {
        code: PIN_GATE_CODES.locked,
        message: lockout.isManuallyLocked
          ? "Outgoing transactions are restricted on this account. Please contact support."
          : "Too many incorrect PIN attempts. Money-out transactions are paused for 24 hours. " +
            "You can still sign in, check your balance and view your transaction history.",
        lockedUntil: lockout.lockedUntil,
        transfersRestrictedUntil: lockout.lockedUntil,
        isManuallyLocked: lockout.isManuallyLocked,
      },
    };
  }

  const [rec] = await db
    .select({
      transferPinHash: users.transferPinHash,
      forcesPinReset: users.forcesPinReset,
    })
    .from(users)
    .where(eq(users.id, userId));
  if (!rec?.transferPinHash || rec.forcesPinReset) {
    return {
      ok: false,
      status: 403,
      body: {
        code: PIN_GATE_CODES.setupRequired,
        message:
          "Create or reset your 4-digit transaction PIN before moving money. Your funds are safe — this is a one-time security step.",
      },
    };
  }

  if (opts.biometricAuthorized === true) return { ok: true };
  if (opts.webauthnAuthorized === true) return { ok: true };

  const pin = typeof submittedPin === "string" ? submittedPin.trim() : "";
  if (!pin) {
    return {
      ok: false,
      status: 400,
      body: { code: PIN_GATE_CODES.required, message: "Your transaction PIN is required." },
    };
  }

  const result = await verifyTransferPin(userId, pin, opts.ctx ?? {});

  // The duress PIN: the restriction is already active; answer exactly as a disabled service does.
  if (result.duress) return { ok: false, ...refusalFor("DURESS") };

  if (result.locked) {
    void notifyAccountLocked(userId, result.lockedUntil);
    return {
      ok: false,
      status: 403,
      body: {
        code: PIN_GATE_CODES.locked,
        message:
          "Too many incorrect PIN attempts. Money-out transactions are paused for 24 hours. " +
          "You can still sign in, check your balance and view your transaction history.",
        lockedUntil: result.lockedUntil,
        transfersRestrictedUntil: result.lockedUntil,
      },
    };
  }

  if (!result.valid) {
    const left = result.attemptsLeft ?? 0;
    return {
      ok: false,
      status: 401,
      body: {
        code: PIN_GATE_CODES.wrong,
        message: `Incorrect transaction PIN. ${left} attempt${left === 1 ? "" : "s"} remaining.`,
        attemptsLeft: left,
      },
    };
  }

  return { ok: true };
}

export function consumeBiometricAuthorization(req: any, scope: TxnBiometricScope): boolean {
  const nonce = req?.body?.biometricAuthorization;
  if (typeof nonce !== "string" || nonce.trim() === "") return false;

  const deviceId =
    typeof req?.headers?.["x-device-id"] === "string"
      ? (req.headers["x-device-id"] as string).trim()
      : undefined;

  const rawAmount = Number(req?.body?.amount);
  const amount = Number.isFinite(rawAmount) && rawAmount > 0 ? rawAmount : null;

  const result = consumeTxnBiometricGrant(req?.session, nonce, scope, deviceId, new Date(), amount);
  return result.ok;
}

export function consumeWebauthnAuthorization(req: any, scope: WebauthnScope): boolean {
  const nonce = req?.body?.webauthnAuthorization;
  if (typeof nonce !== "string" || nonce.trim() === "") return false;

  const result = consumeWebauthnGrant(req?.session, nonce, scope);
  return result.ok;
}

async function notifyAccountLocked(userId: string, lockedUntil?: Date): Promise<void> {
  try {
    const [u] = await db
      .select({ email: users.email, firstName: users.firstName })
      .from(users)
      .where(eq(users.id, userId));
    if (!u?.email) return;
    const when = new Date(lockedUntil ?? Date.now() + 86_400_000).toLocaleString("en-NG", {
      timeZone: "Africa/Lagos",
    });
    await sendEmail({
      to: u.email,
      subject: "Your PulsePay Account Has Been Locked",
      html: accountLockedEmailHtml(u.firstName || "there", "Too many incorrect PIN attempts.", when),
    });
  } catch {
  }
}

export function requirePinForDebit(
  getUserId: (req: any) => string | undefined,
  scope: TxnBiometricScope = "transfer",
) {
  return async (req: any, res: any, next: any): Promise<void> => {
    const userId = getUserId(req);
    if (!userId) {
      res.status(401).json({ message: "Unauthorized" });
      return;
    }
    const outcome = await checkPinForDebit(userId, req.body?.pin, {
      biometricAuthorized: consumeBiometricAuthorization(req, scope),
      webauthnAuthorized: consumeWebauthnAuthorization(req, scope as unknown as WebauthnScope),
      ctx: pinContextOf(req),
    });
    if (!outcome.ok) {
      res.status(outcome.status).json(outcome.body);
      return;
    }
    if (req.session) req.session.stepUpVerifiedAt = Date.now();
    next();
  };
}
