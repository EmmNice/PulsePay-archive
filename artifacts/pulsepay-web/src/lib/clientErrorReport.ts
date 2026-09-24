import { API_BASE } from "./apiBase";

declare const __PULSEPAY_BUILD__: string;
export const BUILD_ID: string =
  typeof __PULSEPAY_BUILD__ === "string" ? __PULSEPAY_BUILD__ : "unknown";

const REF_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export function newErrorRef(): string {
  const size = 6;
  const out: string[] = [];
  try {
    const buf = new Uint8Array(size);
    crypto.getRandomValues(buf);
    for (let i = 0; i < size; i++) out.push(REF_ALPHABET[buf[i] % REF_ALPHABET.length]);
  } catch {
    for (let i = 0; i < size; i++) {
      out.push(REF_ALPHABET[Math.floor(Math.random() * REF_ALPHABET.length)]);
    }
  }
  return `PP-${out.join("")}`;
}

export function isChunkLoadError(error: unknown): boolean {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? "");
  return (
    /Failed to fetch dynamically imported module/i.test(message) ||
    /error loading dynamically imported module/i.test(message) ||
    /Importing a module script failed/i.test(message) ||
    /Unable to preload CSS/i.test(message) ||
    /ChunkLoadError/i.test(message) ||
    /Loading chunk \S+ failed/i.test(message) ||
    /'text\/html' is not a valid JavaScript MIME type/i.test(message)
  );
}

export type ClientErrorKind = "render" | "chunk_load" | "unhandled";

const MAX_REPORTS_PER_PAGE_LOAD = 5;
let reportsSent = 0;

export function __resetClientErrorReporterForTests(): void {
  reportsSent = 0;
}

export interface ClientErrorReport {
  kind: ClientErrorKind;
  error: unknown;
  componentStack?: string | null;
  ref?: string | null;
}

export function reportClientError(report: ClientErrorReport): void {
  if (reportsSent >= MAX_REPORTS_PER_PAGE_LOAD) return;
  reportsSent += 1;

  const error = report.error;
  const body = {
    ref: report.ref ?? null,
    kind: report.kind,
    message: error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? ""),
    stack: error instanceof Error ? error.stack ?? null : null,
    componentStack: report.componentStack ?? null,
    route: typeof window !== "undefined" ? window.location.pathname : null,
    build: BUILD_ID,
    userAgent: typeof navigator !== "undefined" ? navigator.userAgent : null,
  };

  try {
    void fetch(`${API_BASE}/api/client-error`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      keepalive: true,
      credentials: "omit",
    }).catch(() => {});
  } catch {
  }
}
