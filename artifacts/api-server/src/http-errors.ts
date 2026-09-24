import type { Response } from "express";

export const GENERIC_INTERNAL_MESSAGE =
  "Something went wrong on our side. Please try again, or contact support if it keeps happening.";

export function internalError(
  res: Response,
  err: unknown,
  fallback: string = GENERIC_INTERNAL_MESSAGE,
  context?: string,
): void {
  const e = err as any;
  const label = context ? `[${context}] ` : "";
  console.error(`${label}unhandled failure:`, e?.stack ?? e?.message ?? e);
  if (e?.code || e?.constraint || e?.detail) {
    console.error(
      `${label}error detail: code=${e.code ?? "-"} constraint=${e.constraint ?? "-"} detail=${e.detail ?? "-"}`,
    );
  }
  if (res.headersSent) return;
  res.status(500).json({ message: fallback });
}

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

export function terminalErrorHandler(
  err: unknown,
  _req: unknown,
  res: Response,
  next: (e?: unknown) => void,
): void {
  if (res.headersSent) {
    console.error("[terminalErrorHandler] failure after headers were sent:", (err as any)?.stack ?? err);
    next(err);
    return;
  }

  const e = err as any;
  const known = typeof e?.type === "string" ? REQUEST_ERROR_RESPONSES[e.type] : undefined;

  if (known) {
    console.warn(
      `[terminalErrorHandler] ${known.code} (${e.type})` +
        (typeof e.length === "number" ? ` length=${e.length}` : "") +
        (typeof e.limit === "number" ? ` limit=${e.limit}` : ""),
    );
    res.status(known.status).json({ code: known.code, message: known.message });
    return;
  }

  if (e?.code === "LIMIT_FILE_SIZE") {
    const tooLarge = REQUEST_ERROR_RESPONSES["entity.too.large"];
    console.warn("[terminalErrorHandler] LIMIT_FILE_SIZE from an upload");
    res.status(tooLarge.status).json({ code: tooLarge.code, message: tooLarge.message });
    return;
  }

  const status = Number(e?.status ?? e?.statusCode);
  if (Number.isInteger(status) && status >= 400 && status < 500) {
    console.warn(`[terminalErrorHandler] ${status} raised outside a handler:`, e?.message ?? e);
    res.status(status).json({ message: "That request could not be processed." });
    return;
  }

  internalError(res, err, GENERIC_INTERNAL_MESSAGE, "unhandled");
}
