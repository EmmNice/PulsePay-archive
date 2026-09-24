import type { Express, Request, Response } from "express";
import { clientErrorLimiter } from "./security";
import { getClientIp, logSecurityEvent } from "./securityTelemetry";

const LIMITS = {
  ref: 24,
  kind: 40,
  message: 300,
  stack: 2_000,
  componentStack: 1_500,
  route: 200,
  build: 40,
  userAgent: 200,
} as const;

const KINDS = new Set([
  "render",
  "chunk_load",
  "unhandled",
  "launch_failed",
]);

export function scrubClientText(input: string): string {
  return (
    input
      .replace(/([?#])[^\s)'"]{1,}/g, "$1[redacted]")
      .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email]")
      .replace(/\b[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[token]")
      .replace(/\bBearer\s+[\w.\-+/=]+/gi, "Bearer [redacted]")
      .replace(/\d{6,}/g, "[number]")
  );
}

const SCRUB_INPUT_CEILING_MULTIPLE = 4;

function cap(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const bounded = trimmed.length > max * SCRUB_INPUT_CEILING_MULTIPLE
    ? trimmed.slice(0, max * SCRUB_INPUT_CEILING_MULTIPLE)
    : trimmed;
  const cleaned = scrubClientText(bounded);
  if (!cleaned) return null;
  const wasCut = trimmed.length > bounded.length;
  if (cleaned.length > max) return `${cleaned.slice(0, max)}…[truncated]`;
  return wasCut ? `${cleaned}…[truncated]` : cleaned;
}

function buildOf(raw: unknown): string {
  if (typeof raw !== "string") return "?";
  const trimmed = raw.trim();
  if (/^[0-9a-f]{4,40}$/i.test(trimmed)) return trimmed;
  if (trimmed === "dev" || trimmed === "unknown") return trimmed;
  return "?";
}

export interface SanitisedClientError {
  ref: string | null;
  kind: string;
  message: string;
  details: string;
}

export function sanitiseClientError(body: unknown): SanitisedClientError {
  const b = (body ?? {}) as Record<string, unknown>;

  const rawKind = typeof b.kind === "string" ? b.kind.trim().toLowerCase() : "";
  const kind = KINDS.has(rawKind) ? rawKind : "render";

  const message = cap(b.message, LIMITS.message) ?? "(no message)";
  const parts = [
    `kind=${kind}`,
    `route=${cap(b.route, LIMITS.route) ?? "?"}`,
    `build=${buildOf(b.build)}`,
    `msg=${message}`,
  ];
  const stack = cap(b.stack, LIMITS.stack);
  if (stack) parts.push(`stack=${stack}`);
  const componentStack = cap(b.componentStack, LIMITS.componentStack);
  if (componentStack) parts.push(`componentStack=${componentStack}`);
  const ua = cap(b.userAgent, LIMITS.userAgent);
  if (ua) parts.push(`ua=${ua}`);

  return {
    ref: cap(b.ref, LIMITS.ref),
    kind,
    message,
    details: parts.join(" | "),
  };
}

export function registerClientErrorRoute(app: Express): void {
  app.post("/api/client-error", clientErrorLimiter, async (req: Request, res: Response) => {
    res.status(204).end();

    try {
      const report = sanitiseClientError(req.body);
      await logSecurityEvent("client_error", {
        userId: (req as any).session?.userId ?? null,
        ipAddress: getClientIp(req),
        endpoint: report.ref ? `client:${report.kind}:${report.ref}` : `client:${report.kind}`,
        details: report.details,
      });
    } catch {
    }
  });
}
