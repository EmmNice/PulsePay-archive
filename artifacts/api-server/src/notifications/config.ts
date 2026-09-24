function env(name: string): string | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
}

interface PushConfigShape {
  readonly accessToken: string | undefined;
  readonly configured: boolean;
  readonly sendUrl: string;
  readonly receiptsUrl: string;
}

export const pushConfig: PushConfigShape = {
  get accessToken(): string | undefined {
    return env("EXPO_ACCESS_TOKEN");
  },
  get configured(): boolean {
    return !!pushConfig.accessToken;
  },
  get sendUrl(): string {
    return env("EXPO_PUSH_SEND_URL") ?? "https://exp.host/--/api/v2/push/send";
  },
  get receiptsUrl(): string {
    return (
      env("EXPO_PUSH_RECEIPTS_URL") ?? "https://exp.host/--/api/v2/push/getReceipts"
    );
  },
};

export const MAX_MESSAGES_PER_SEND = 100;
export const MAX_TICKETS_PER_RECEIPT_QUERY = 1000;

export const SEND_CONCURRENCY = 4;

export const RECEIPT_MIN_AGE_MS = 15 * 60_000;

export const RECEIPT_RETENTION_MS = 72 * 60 * 60_000;

export const OUTBOX_BATCH_SIZE = 500;

const EXPO_TOKEN = /^ExponentPushToken\[[^\]\s]+\]$/;

export function isExpoPushToken(value: unknown): value is string {
  return typeof value === "string" && EXPO_TOKEN.test(value);
}
