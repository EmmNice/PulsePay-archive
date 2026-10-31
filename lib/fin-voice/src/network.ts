/*
 * What went wrong with a request, in terms that decide what to do next.
 *
 * The old rule was "anything that is not an HTTP error is a connection problem", which told
 * customers on a working but slow connection to check their internet. These kinds separate:
 *   offline      the phone cannot reach PulsePay at all (confirmed by a health check);
 *   stalled      a connection opened but stopped delivering bytes;
 *   timeout      the request ran out of time overall;
 *   gateway      CloudFront or the load balancer answered instead of the API (502/503/504 without a
 *                Fin reply), usually a dropped origin connection: worth retrying;
 *   server       PulsePay answered with an error of its own;
 *   rate_limited too many requests;
 *   auth         the session is not valid;
 *   client       the request itself was refused (4xx);
 *   aborted      the customer cancelled (interrupted Fin, closed the screen).
 */

export type FailureKind =
  | "offline"
  | "stalled"
  | "timeout"
  | "gateway"
  | "server"
  | "rate_limited"
  | "auth"
  | "client"
  | "aborted";

export class FinRequestError extends Error {
  constructor(
    readonly kind: FailureKind,
    message: string,
    readonly status: number | null = null,
    readonly body: Record<string, unknown> | null = null,
  ) {
    super(message);
    this.name = "FinRequestError";
  }
}

/** The kind of a failed HTTP response. */
export function kindForStatus(status: number, body: Record<string, unknown> | null): FailureKind {
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate_limited";
  if (status === 408) return "timeout";
  if (status === 502 || status === 503 || status === 504) {
    // A Fin reply in the body means the API itself answered; anything else came from the edge.
    return body && typeof body.reply === "string" ? "server" : "gateway";
  }
  if (status >= 500) return "server";
  return "client";
}

/** The kind of a thrown error (no HTTP response at all). */
export function kindForError(err: unknown): FailureKind {
  if (err instanceof FinRequestError) return err.kind;
  const e = err as { name?: string; message?: string } | null;
  const name = String(e?.name ?? "");
  const message = String(e?.message ?? "");
  if (name === "AbortError" || /aborted/i.test(message)) return "aborted";
  if (name === "TimeoutError" || /timed? ?out/i.test(message)) return "timeout";
  // React Native: "Network request failed"; browsers: "Failed to fetch", "NetworkError", "Load failed".
  return "offline";
}

/** Whether trying the same request again can help. */
export function isRetryable(kind: FailureKind): boolean {
  return kind === "offline" || kind === "stalled" || kind === "timeout" || kind === "gateway" || kind === "server";
}

/**
 * Wait before attempt `attempt` (1-based retry number): exponential with full jitter, so many phones
 * recovering from the same outage do not retry in lockstep.
 */
export function backoffMs(attempt: number, opts: { baseMs?: number; maxMs?: number; random?: () => number } = {}): number {
  const base = opts.baseMs ?? 800;
  const max = opts.maxMs ?? 8_000;
  const random = opts.random ?? Math.random;
  const ceiling = Math.min(max, base * 2 ** Math.max(0, attempt - 1));
  return Math.round(ceiling / 2 + random() * (ceiling / 2));
}

/** What the customer is told when Fin could not answer, by kind. Honest about whose side it is. */
export function finFailureMessage(kind: FailureKind, serverReply?: string | null): string {
  if (serverReply && serverReply.trim()) return serverReply;
  switch (kind) {
    case "offline":
      return "You seem to be offline, so I couldn't get your answer. Check your data or Wi-Fi and ask again. Nothing in your account was changed.";
    case "stalled":
    case "timeout":
    case "gateway":
      return "Your connection is too slow right now for me to get the answer through. Please try again in a moment. Nothing in your account was changed.";
    case "server":
      return "I'm having trouble on my side right now, not with your connection. Please try again in a moment.";
    case "rate_limited":
      return "I’m receiving too many questions right now. Please wait a minute and ask again.";
    case "auth":
      return "Your session needs to be refreshed before I can read your account. Please sign in again.";
    case "aborted":
      return "";
    default:
      return "I could not answer that just now. Please try again.";
  }
}
