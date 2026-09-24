import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";

const SIGNED_EXACT_PREFIXES = ["/api/transfers/internal", "/api/transfers/external"] as const;

export function pathIsSigned(path: string): boolean {
  if (SIGNED_EXACT_PREFIXES.some((p) => path === p || path.startsWith(`${p}?`))) return true;
  if (/^\/api\/cards\/[^/]+\/(fund|withdraw)(\?|$)/.test(path)) return true;
  return false;
}

export function computeSignatureHeaders(
  method: string,
  path: string,
  bodyText: string | undefined,
  secret: string | null,
  nowMs: number = Date.now(),
): Record<string, string> | null {
  if (!secret || !pathIsSigned(path)) return null;

  const timestamp = String(nowMs);
  const bodyHash = bytesToHex(sha256(utf8ToBytes(bodyText ?? "")));
  const canonical = `${method.toUpperCase()}\n${path}\n${timestamp}\n${bodyHash}`;
  const signature = bytesToHex(hmac(sha256, hexToBytes(secret), utf8ToBytes(canonical)));

  return {
    "X-Signature": signature,
    "X-Signature-Timestamp": timestamp,
  };
}
