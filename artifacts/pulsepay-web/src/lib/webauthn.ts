/**
 * WebAuthn/Passkey step-up for the transaction PIN — the web equivalent of
 * mobile's `lib/biometricPinAuth.ts`, talking to `api-server/src/webauthn.ts`.
 *
 * ## What this is, and is not
 *
 * Not a passkey LOGIN. PulsePay has no passkey-based sign-in; the password
 * remains the only way into the account. This is a step-up for the
 * TRANSACTION PIN specifically — the same relationship mobile's Face ID has to
 * its 4-digit PIN. A passkey assertion here produces a single-use, scoped,
 * 90-second grant that a money-moving request sends as an ALTERNATIVE to the
 * PIN, verified by the same `pinGate.checkPinForDebit` every other authorising
 * path goes through.
 *
 * ## Registration requires the current PIN
 *
 * Enrolling a passkey proves nothing on its own about who is sitting at the
 * keyboard; it only proves control of this browser/authenticator. The server
 * requires the current transaction PIN before it will register one, exactly
 * as mobile's biometric enrolment does — a shortcut to the PIN has to be
 * created by someone who already knows it.
 */
import {
  startRegistration,
  startAuthentication,
  browserSupportsWebAuthn,
} from "@simplewebauthn/browser";
import { apiRequest, ApiError } from "./queryClient";

/** Mirrors the server's `WebauthnScope` — kept as its own literal union for the
 * same reason the server keeps it separate from the mobile `TxnBiometricScope`:
 * the two clients evolve independently even when their values happen to match. */
export type WebauthnScope =
  | "transfer"
  | "card_fund"
  /*
   * Draining a card back to the wallet — its own scope, not part of `card_fund`. A grant
   * the customer minted to put money ONTO a card must not silently authorise taking it
   * off again; see the note on `TXN_BIOMETRIC_SCOPES` in the server's `biometricPin.ts`.
   */
  | "card_withdraw"
  /*
   * Issuing a card. Separate from `card_fund` because funding moves the customer's own money
   * onto a card they already hold, whereas this buys one and enrols them in a recurring
   * monthly maintenance charge.
   */
  | "card_create"
  | "card_reveal"
  | "card_terminate"
  /*
   * Buying a gift card. A wallet debit that converts a balance into a bearer instrument, which is
   * why it is not `transfer`: somebody authorising money to a friend has not authorised turning
   * their balance into a voucher code that anyone holding it can spend.
   */
  | "voucher_purchase"
  /*
   * Showing a stored voucher code and PIN — the analogue of `card_reveal`, and separate from
   * `voucher_purchase` because the two acts happen on different days. A grant minted to buy a card
   * must not still authorise revealing its code weeks later.
   */
  | "voucher_reveal";

export function isWebauthnSupported(): boolean {
  try {
    return browserSupportsWebAuthn();
  } catch {
    return false;
  }
}

export interface WebauthnStatus {
  enrolled: boolean;
  deviceLabel: string | null;
  registeredAt: string | null;
}

export async function fetchWebauthnStatus(): Promise<WebauthnStatus> {
  const res = await apiRequest("GET", "/api/auth/webauthn/status");
  return res.json();
}

export type WebauthnRegisterResult =
  | { ok: true; deviceLabel: string | null }
  | {
      ok: false;
      reason:
        | "unsupported"
        | "cancelled"
        | "refused"
        /** The server's real PIN gate rejected it — WRONG_PIN / ACCOUNT_LOCKED / PIN_SETUP_REQUIRED. */
        | "pin_gate";
      message?: string;
      code?: string;
      attemptsLeft?: number;
    };

/**
 * Register a passkey for step-up authorisation. Requires the current
 * transaction PIN, verified server-side through the real PIN gate.
 *
 * A label naming the platform/browser is sent along for the security screen —
 * "This device" is the only thing a customer has to recognise it by later,
 * since WebAuthn deliberately gives the relying party no other identifying
 * information about the authenticator.
 */
export async function registerWebauthnCredential(pin: string): Promise<WebauthnRegisterResult> {
  if (!isWebauthnSupported()) return { ok: false, reason: "unsupported" };

  try {
    const optionsRes = await apiRequest("GET", "/api/auth/webauthn/register/options");
    const options = await optionsRes.json();

    let credential;
    try {
      credential = await startRegistration({ optionsJSON: options });
    } catch {
      // The browser/OS cancelled the ceremony (user dismissed the prompt, or
      // no authenticator was available). Not a server-side refusal.
      return { ok: false, reason: "cancelled" };
    }

    const deviceLabel = guessDeviceLabel();
    const verifyRes = await apiRequest("POST", "/api/auth/webauthn/register/verify", {
      credential,
      pin,
      deviceLabel,
    });
    const body = await verifyRes.json();
    return { ok: true, deviceLabel: body.deviceLabel ?? deviceLabel };
  } catch (err) {
    if (err instanceof ApiError) {
      const isPinGateCode = ["WRONG_PIN", "ACCOUNT_LOCKED", "PIN_SETUP_REQUIRED", "PIN_REQUIRED"].includes(
        err.code ?? "",
      );
      return {
        ok: false,
        reason: isPinGateCode ? "pin_gate" : "refused",
        message: err.message,
        code: err.code,
        attemptsLeft: typeof (err.data as any)?.attemptsLeft === "number" ? (err.data as any).attemptsLeft : undefined,
      };
    }
    return { ok: false, reason: "refused" };
  }
}

export async function revokeWebauthnCredential(): Promise<void> {
  await apiRequest("POST", "/api/auth/webauthn/revoke");
}

export type WebauthnAuthorizeResult =
  | { ok: true; nonce: string }
  /** Every non-success collapses to the same reaction: show the PIN pad. */
  | { ok: false; reason: "not_enrolled" | "cancelled" | "refused" };

/**
 * Attempt a passkey step-up for one scoped action. Never throws — every
 * failure resolves to `{ ok: false }` so the caller can fall back to the PIN
 * pad without a special error path.
 */
export async function attemptWebauthnAuthorization(scope: WebauthnScope): Promise<WebauthnAuthorizeResult> {
  if (!isWebauthnSupported()) return { ok: false, reason: "not_enrolled" };

  try {
    const optionsRes = await apiRequest(
      "GET",
      `/api/auth/webauthn/authorize/options?scope=${encodeURIComponent(scope)}`,
    );
    const options = await optionsRes.json();

    let credential;
    try {
      credential = await startAuthentication({ optionsJSON: options });
    } catch {
      return { ok: false, reason: "cancelled" };
    }

    const verifyRes = await apiRequest("POST", "/api/auth/webauthn/authorize/verify", { credential });
    const body = await verifyRes.json();
    return { ok: true, nonce: body.webauthnAuthorization };
  } catch (err) {
    if (err instanceof ApiError && err.code === "WEBAUTHN_NOT_ENROLLED") {
      return { ok: false, reason: "not_enrolled" };
    }
    return { ok: false, reason: "refused" };
  }
}

/** A rough, honest label for the security screen — never claims more precision than the UA string can support. */
function guessDeviceLabel(): string {
  const ua = navigator.userAgent;
  const os = /Windows/.test(ua)
    ? "Windows"
    : /Mac OS/.test(ua)
      ? "Mac"
      : /Android/.test(ua)
        ? "Android"
        : /iPhone|iPad/.test(ua)
          ? "iOS"
          : "this device";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /Chrome\//.test(ua)
      ? "Chrome"
      : /Firefox\//.test(ua)
        ? "Firefox"
        : /Safari\//.test(ua)
          ? "Safari"
          : "browser";
  return `${browser} on ${os}`;
}
