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


/**
 * How a body-parser / upload rejection is answered.
 *
 * Keyed by the `type` body-parser puts on its errors. Each entry is a status and a
 * stable machine-readable code, so a client can branch without string-matching, plus
 * wording that tells the customer what to do rather than what broke.
 */
const REQUEST_ERROR_RESPONSES: Record<string, { status: number; code: string; message: string }> = {
  "entity.too.large": {
    status: 413,
    code: "PAYLOAD_TOO_LARGE",
    message: "That request was too large. If you were uploading a photo, try a smaller one.",
  },
  "entity.parse.failed": {
    status: 400,
    code: "MALFORMED_JSON",
    message: "That request could not be read. Please try again.",
  },
  "entity.verify.failed": {
    status: 400,
    code: "MALFORMED_REQUEST",
    message: "That request could not be read. Please try again.",
  },
  "encoding.unsupported": {
    status: 415,
    code: "UNSUPPORTED_ENCODING",
    message: "That request used an encoding we do not support.",
  },
  "charset.unsupported": {
    status: 415,
    code: "UNSUPPORTED_CHARSET",
    message: "That request used a character set we do not support.",
  },
  "request.aborted": {
    status: 400,
    code: "REQUEST_ABORTED",
    message: "The request ended before it finished sending.",
  },
  "request.size.invalid": {
    status: 400,
    code: "CONTENT_LENGTH_MISMATCH",
    message: "That request could not be read. Please try again.",
  },
};

/**
 * The terminal Express error handler.
 *
 * ## Why this had to exist
 *
 * There was no error-handling middleware anywhere in the application, so anything
 * that reached `next(err)` — rather than being caught inside a route's own
 * `try/catch` — fell through to Express's built-in `finalhandler`. The body-size
 * limits are exactly that kind of error: `express.json({ limit })` rejects an
 * oversized body from middleware, before any route runs.
 *
 * `finalhandler` includes `err.stack` in the response body whenever Express thinks
 * it is not in production, and Express decides that by comparing `NODE_ENV` to the
 * literal string `"production"` WITHOUT trimming it. Measured on this codebase, a
 * request over the limit returned:
 *
 *     NODE_ENV="development"   → 413 text/html, full stack, absolute file paths
 *     NODE_ENV="production "   → 413 text/html, full stack, absolute file paths
 *     NODE_ENV="production"    → 413 text/html, "Payload Too Large"
 *
 * The middle line is the reason this is a real finding rather than a theoretical
 * one: `readiness.ts` carries a `nodeEnvHasStrayWhitespace` check precisely because
 * this deployment has run with `"production "` — a trailing space — before. A
 * control that depends on an environment variable being byte-exact is a control
 * that was already observed failing.
 *
 * The stack names the dependency tree and the absolute paths of the container's
 * filesystem. That is a map of the inside of the system, which is the one thing
 * `internalError` above exists to stop 500s handing out; it was reachable by posting
 * a large body to any endpoint.
 *
 * ## Why it also fixes a client contract, not just disclosure
 *
 * Even correctly configured, `finalhandler` answers `text/html`. Every client here
 * parses JSON, so an oversized upload surfaced as a JSON parse error rather than
 * "that photo is too big" — the same defect the `/api` 404 catch-all in `app.ts` was
 * added to fix, in the one place a route could not fix it for itself. So the known
 * request-level rejections get a status, a stable `code` and wording a customer can
 * act on, and everything unrecognised is funnelled into `internalError`, which
 * already logs in full and says nothing.
 *
 * Deliberately NOT a place to classify application errors: a route that knows what
 * went wrong should still answer 4xx itself. This is the backstop for failures that
 * happen before or outside a handler.
 */
export function terminalErrorHandler(
  err: unknown,
  _req: unknown,
  res: Response,
  next: (e?: unknown) => void,
): void {
  /*
   * Once the headers are out, the only correct move is to hand back to Express so it
   * destroys the connection. Writing a second status would throw, and writing a JSON
   * body after a partially-streamed response would corrupt it.
   */
  if (res.headersSent) {
    console.error("[terminalErrorHandler] failure after headers were sent:", (err as any)?.stack ?? err);
    next(err);
    return;
  }

  const e = err as any;
  const known = typeof e?.type === "string" ? REQUEST_ERROR_RESPONSES[e.type] : undefined;

  if (known) {
    /*
     * Logged at warn-level detail without the stack: an oversized or malformed body is
     * a client mistake or a probe, not a fault in this system, and a stack per
     * occurrence would let anyone fill the log by posting garbage.
     */
    console.warn(
      `[terminalErrorHandler] ${known.code} (${e.type})` +
        (typeof e.length === "number" ? ` length=${e.length}` : "") +
        (typeof e.limit === "number" ? ` limit=${e.limit}` : ""),
    );
    res.status(known.status).json({ code: known.code, message: known.message });
    return;
  }

  /*
   * Multer reports upload limits with a `code` rather than a `type`. Mapped here so a
   * file too large for the KYC document upload gets the same answer as a JSON body
   * too large, instead of a 500.
   */
  if (e?.code === "LIMIT_FILE_SIZE") {
    const tooLarge = REQUEST_ERROR_RESPONSES["entity.too.large"];
    console.warn("[terminalErrorHandler] LIMIT_FILE_SIZE from an upload");
    res.status(tooLarge.status).json({ code: tooLarge.code, message: tooLarge.message });
    return;
  }

  /*
   * A 4xx raised deliberately as an error object (http-errors style) keeps its status,
   * but never its message — the message is whatever threw, and this handler cannot
   * tell a hand-written sentence from a library's internal one.
   */
  const status = Number(e?.status ?? e?.statusCode);
  if (Number.isInteger(status) && status >= 400 && status < 500) {
    console.warn(`[terminalErrorHandler] ${status} raised outside a handler:`, e?.message ?? e);
    res.status(status).json({ message: "That request could not be processed." });
    return;
  }

  internalError(res, err, GENERIC_INTERNAL_MESSAGE, "unhandled");
}
