export interface ProviderFailure {
  provider: string;
  operation: string;
  at: string;
  status?: number;
  code?: string;
  message: string;
  detail?: string;
}

const MAX_ENTRIES = 25;
const failures: ProviderFailure[] = [];

export function scrubProviderMessage(input: string): string {
  return input
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/gi, "Bearer [redacted]")
    .replace(/("?(?:api[_-]?key|secret|token|password)"?\s*[:=]\s*"?)[^",\s}]+/gi, "$1[redacted]")
    .replace(/\d[\d\s-]{9,}\d/g, (match) => {
      const digits = match.replace(/\D/g, "");
      return `[redacted:${digits.length}-digits]`;
    })
    .slice(0, 600);
}

export function recordProviderFailure(
  provider: string,
  operation: string,
  err: unknown,
): void {
  const anyErr = err as any;
  failures.unshift({
    provider,
    operation,
    at: new Date().toISOString(),
    status: typeof anyErr?.status === "number" ? anyErr.status : undefined,
    code: typeof anyErr?.code === "string" ? anyErr.code : undefined,
    message: scrubProviderMessage(
      typeof anyErr?.message === "string" && anyErr.message
        ? anyErr.message
        : String(err ?? "unknown"),
    ),
    detail: anyErr?.detail
      ? scrubProviderMessage(
          typeof anyErr.detail === "string" ? anyErr.detail : JSON.stringify(anyErr.detail),
        )
      : undefined,
  });
  if (failures.length > MAX_ENTRIES) failures.length = MAX_ENTRIES;
}

export function recentProviderFailures(): ProviderFailure[] {
  return [...failures];
}

export function resetProviderFailures(): void {
  failures.length = 0;
}
