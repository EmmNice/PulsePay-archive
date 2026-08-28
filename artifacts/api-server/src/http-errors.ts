/**
 * Answering an unexpected failure without describing the inside of the system.
 *
 * WHY THIS EXISTS
 * ─────────────────────────────────────────────────────────────────────────────
 * 156 handlers in routes.ts answered a caught exception with
 *
 *     res.status(500).json({ message: e.message })
 *
 * where `e` is an un-narrowed `any`. Whatever threw got to write the response
 * body. In practice that meant:
 *
 *   - Postgres errors, which carry the table, column and constraint names and a
 *     fragment of the failing statement. A schema map, handed out one 500 at a
 *     time.
 *   - Provider errors, which routinely echo the request that caused them. On the
 *     KYC route that meant a customer's own BVN, date of birth and phone number
 *     came back over HTTP (fixed separately, and the reason this helper exists).
 *   - Internal file paths and stack fragments from anything that threw a bare
 *     Error.
 *
 * WHY A 500 NEVER CARRIES THE REASON
 * ─────────────────────────────────────────────────────────────────────────────
 * A 500 means "we did not anticipate this". Nothing an unanticipated failure has
 * to say is fit for a customer, and if a handler DOES have something to tell the
 * caller — insufficient balance, a limit, a bad reference — that is a 4xx and it
 * is written explicitly. Those paths are untouched: `respondToDebitFailure` and
 * the `e.message?.startsWith("Insufficient") ? 400 : 500` handlers still return
 * their own wording, because they classify the error before answering.
 *
 * So the split is by status code, which is exactly where it belongs: 4xx says
 * what is wrong, 5xx says only that something is.
 *
 * The operator loses nothing. The full error, including the stack, goes to the
 * log — and it goes there unconditionally, which the old pattern did not
 * guarantee: dozens of those sites returned `e.message` and never logged at all,
 * so the only record of a failure was the response the customer had already
 * closed.
 */
import type { Response } from "express";

/** What a caller sees when we have nothing safe to tell them. */
export const GENERIC_INTERNAL_MESSAGE =
  "Something went wrong on our side. Please try again, or contact support if it keeps happening.";

/**
 * Log an unexpected failure and answer with a message chosen by US.
 *
 * @param res      the response to write
 * @param err      whatever was caught — no assumptions made about it
 * @param fallback the customer-facing sentence for this route; keep the wording
 *                 the route already used so nothing regresses
 * @param context  a short label for the log, so the entry is findable
 */
export function internalError(
  res: Response,
  err: unknown,
  fallback: string = GENERIC_INTERNAL_MESSAGE,
  context?: string,
): void {
  const e = err as any;
  const label = context ? `[${context}] ` : "";
  // Stack first: it identifies the throw site, which the message often does not.
  console.error(`${label}unhandled failure:`, e?.stack ?? e?.message ?? e);
  // Postgres attaches these; printing them separately makes a schema error
  // diagnosable from the log alone rather than from the response body.
  if (e?.code || e?.constraint || e?.detail) {
    console.error(
      `${label}error detail: code=${e.code ?? "-"} constraint=${e.constraint ?? "-"} detail=${e.detail ?? "-"}`,
    );
  }
  if (res.headersSent) return;
  res.status(500).json({ message: fallback });
}
