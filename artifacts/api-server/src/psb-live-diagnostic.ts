import { createHash, timingSafeEqual } from "node:crypto";

export type PsbDiagnosticCategory =
  | "duplicate-reference"
  | "insufficient-provider-balance"
  | "debit-account-rejected"
  | "destination-rejected"
  | "reference-rejected"
  | "authentication-rejected"
  | "provider-unavailable"
  | "not-found"
  | "other"
  | "none";

export function classifyPsbDiagnosticMessage(input: unknown): PsbDiagnosticCategory {
  const text = String(input ?? "").trim().toLowerCase();
  if (!text) return "none";
  if (/duplicate|already\s+(?:used|exist)|slip\s*\/\s*instrument/.test(text)) {
    return "duplicate-reference";
  }
  if (/insufficient|low\s+(?:fund|balance)|balance\s+(?:is\s+)?(?:low|not\s+enough)/.test(text)) {
    return "insufficient-provider-balance";
  }
  if (/debit\s*account|source\s*account|account\s+(?:invalid|blocked|restricted|not\s+found)/.test(text)) {
    return "debit-account-rejected";
  }
  if (/phone|msisdn|recipient|network|destination/.test(text)) return "destination-rejected";
  if (/reference/.test(text) && /invalid|length|required|format|between/.test(text)) {
    return "reference-rejected";
  }
  if (/auth|credential|token|unauthori[sz]ed|forbidden/.test(text)) {
    return "authentication-rejected";
  }
  if (/timeout|unreachable|connection|temporar|unavailable|internal\s+server/.test(text)) {
    return "provider-unavailable";
  }
  if (/not\s+found|\b404\b/.test(text)) return "not-found";
  return "other";
}

export function safePsbDiagnosticResponseCode(input: unknown): string | null {
  const value = String(input ?? "").trim();
  if (!value) return null;
  return ["200", "202", "300", "400", "401", "403", "404", "500", "502", "503", "504"].includes(value)
    ? value
    : "OTHER";
}

export function safeVtpassDiagnosticStatus(input: unknown): string {
  const value = String(input ?? "").trim().toUpperCase();
  return ["DELIVERED", "PENDING", "INITIATED", "FAILED", "REVERSED"].includes(value)
    ? value
    : value
      ? "OTHER"
      : "UNKNOWN";
}

export function safePsbDiagnosticStatus(input: unknown): string {
  const value = String(input ?? "").trim().toUpperCase();
  return ["SUCCESS", "FAILED", "PENDING", "PROCESSING", "IN_PROGRESS", "404"].includes(value)
    ? value
    : value
      ? "OTHER"
      : "UNKNOWN";
}

export function livePsbDiagnosticAuthorized(
  expectedToken: string,
  suppliedToken: string,
  expiresAt: string,
  nowMs = Date.now(),
): boolean {
  if (!expectedToken || !suppliedToken || !expiresAt) return false;
  const expiryMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiryMs) || nowMs >= expiryMs) return false;
  const expectedDigest = createHash("sha256").update(expectedToken).digest();
  const suppliedDigest = createHash("sha256").update(suppliedToken).digest();
  return timingSafeEqual(expectedDigest, suppliedDigest);
}
