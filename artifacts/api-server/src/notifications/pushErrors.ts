export type ExpoErrorCode =
  | "DeviceNotRegistered"
  | "MessageTooBig"
  | "MessageRateExceeded"
  | "MismatchSenderId"
  | "InvalidCredentials";

export type PushDisposition =
  | { action: "disable_token"; reason: string }
  | { action: "retry"; reason: string }
  | { action: "abandon"; reason: string }
  | { action: "retry_config_fault"; reason: string };

export function dispositionForCode(
  code: string | undefined,
  message?: string,
): PushDisposition {
  switch (code) {
    case "DeviceNotRegistered":
      return {
        action: "disable_token",
        reason: "DeviceNotRegistered",
      };

    case "MismatchSenderId":
      return {
        action: "retry_config_fault",
        reason:
          "MismatchSenderId — the FCM sender id configured for this project does not match the app. Fix the credentials; do not clear device tokens.",
      };

    case "InvalidCredentials":
      return {
        action: "retry_config_fault",
        reason:
          "InvalidCredentials — the push credentials for this project are wrong or expired. Fix the credentials; do not clear device tokens.",
      };

    case "MessageRateExceeded":
      return { action: "retry", reason: "MessageRateExceeded" };

    case "MessageTooBig":
      return { action: "abandon", reason: "MessageTooBig" };

    default:
      return {
        action: "retry",
        reason: code ? `Unrecognised Expo error: ${code}` : (message ?? "Unknown push failure"),
      };
  }
}

export function shouldDisableToken(disposition: PushDisposition): boolean {
  return disposition.action === "disable_token";
}

export function shouldRetry(disposition: PushDisposition): boolean {
  return (
    disposition.action === "retry" || disposition.action === "retry_config_fault"
  );
}

export function shouldRetryHttpStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

export const BACKOFF_MS: readonly number[] = [
  60_000,
  5 * 60_000,
  25 * 60_000,
  2 * 60 * 60_000,
  10 * 60 * 60_000,
];

export const MAX_ATTEMPTS = BACKOFF_MS.length + 1;

export function nextAttemptDelayMs(attempts: number): number | null {
  if (attempts < 1) return BACKOFF_MS[0];
  return BACKOFF_MS[attempts - 1] ?? null;
}

export const MAX_TITLE_CHARS = 120;
export const MAX_BODY_CHARS = 500;

export function truncateForPush(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1))}…`;
}
