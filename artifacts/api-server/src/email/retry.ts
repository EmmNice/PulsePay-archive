import type { SendResult } from "./types.js";

export const EMAIL_BACKOFF_MS: readonly number[] = [
  2 * 60_000,
  10 * 60_000,
  30 * 60_000,
  2 * 60 * 60_000,
  8 * 60 * 60_000,
];

export const EMAIL_MAX_ATTEMPTS = EMAIL_BACKOFF_MS.length + 1;

export function nextEmailAttemptDelayMs(attempts: number): number | null {
  if (attempts < 1) return EMAIL_BACKOFF_MS[0];
  return EMAIL_BACKOFF_MS[attempts - 1] ?? null;
}

export type EmailDisposition =
  | { action: "sent" }
  | { action: "retry"; reason: string }
  | { action: "abandon"; reason: string }
  | { action: "blocked"; reason: string };

export function dispositionForSend(result: SendResult): EmailDisposition {
  if (result.ok) return { action: "sent" };

  switch (result.skipped) {
    case "no_recipient":
      return { action: "abandon", reason: "no recipient" };
    case "sandbox_blocked":
      return { action: "blocked", reason: result.error ?? "sandbox blocked" };
    case "not_configured":
      return { action: "retry", reason: "provider not configured" };
    case "unsupported_provider":
      return { action: "retry", reason: result.error ?? "unsupported provider" };
    default:
      return { action: "retry", reason: result.error ?? "provider reported failure" };
  }
}

export const EMAIL_CLAIM_STALE_MS = 15 * 60_000;

export const EMAIL_OUTBOX_BATCH_SIZE = 100;

export const EMAIL_SENT_RETENTION_MS = 30 * 24 * 60 * 60_000;
