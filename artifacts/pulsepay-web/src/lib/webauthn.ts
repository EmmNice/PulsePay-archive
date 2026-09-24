import {
  startRegistration,
  startAuthentication,
  browserSupportsWebAuthn,
} from "@simplewebauthn/browser";
import { apiRequest, ApiError } from "./queryClient";

export type WebauthnScope =
  | "transfer"
  | "card_fund"
  | "card_withdraw"
  | "card_create"
  | "card_reveal"
  | "card_terminate"
  | "voucher_purchase"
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
        | "pin_gate";
      message?: string;
      code?: string;
      attemptsLeft?: number;
    };

export async function registerWebauthnCredential(pin: string): Promise<WebauthnRegisterResult> {
  if (!isWebauthnSupported()) return { ok: false, reason: "unsupported" };

  try {
    const optionsRes = await apiRequest("GET", "/api/auth/webauthn/register/options");
    const options = await optionsRes.json();

    let credential;
    try {
      credential = await startRegistration({ optionsJSON: options });
    } catch {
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
  | { ok: false; reason: "not_enrolled" | "cancelled" | "refused" };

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
