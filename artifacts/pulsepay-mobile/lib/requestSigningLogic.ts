/**
 * HMAC request signing — the pure logic, importing nothing.
 *
 * Split from `requestSigning.ts` for the same reason `lockPolicy.ts` is split
 * from `appLock.ts` and `biometricLoginDisplay.ts` from `biometricLogin.ts`:
 * anything that imports `react-native` (even transitively, via
 * `secureStorage.ts`'s `Platform` import) ships Flow-typed source a plain
 * bundler-free test runner cannot parse, so a module that needs to be
 * UNIT-TESTED — not merely source-asserted — has to import nothing that
 * eventually reaches into `react-native`. `computeSignatureHeaders` is exactly
 * that: the actual cryptography this feature depends on, and the part most
 * worth testing byte-for-byte against an independent implementation.
 *
 * See `requestSigning.ts` for what this is for, where the secret comes from,
 * and why it fails open.
 */
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";

/**
 * Endpoints that carry a signature. Mirrors the server's
 * `requireSignedRequestIfEnrolled(getUserId)` wiring in routes.ts — kept as an
 * explicit allowlist rather than "sign everything" so the HMAC computation
 * only runs on the handful of requests per session that are actually
 * money-moving, not on every GET that reads a balance or a transaction list.
 */
const SIGNED_EXACT_PREFIXES = ["/api/transfers/internal", "/api/transfers/external"] as const;

export function pathIsSigned(path: string): boolean {
  if (SIGNED_EXACT_PREFIXES.some((p) => path === p || path.startsWith(`${p}?`))) return true;
  // Vault deposit/withdraw are deliberately NOT signed: they move money only
  // between the customer's own wallet and their own savings vault, so the
  // device-signature layer (which defends money LEAVING to a third party) buys
  // nothing there — and enforcing it locked customers out of their own savings
  // when a device failed to persist the secret. Mirrors the server, which no
  // longer wires the middleware onto those two routes.
  // /api/cards/:cardId/fund and /api/cards/:cardId/withdraw — NOT /reveal and
  // NOT the DELETE for termination, matching exactly the routes the server
  // wired the middleware onto. An unmatched entry here is harmless (the
  // request simply goes out unsigned to an endpoint that doesn't check for
  // one), but matching it is what makes signing actually apply.
  if (/^\/api\/cards\/[^/]+\/(fund|withdraw)(\?|$)/.test(path)) return true;
  return false;
}

/**
 * Compute the two headers for a signed request, or null when there is nothing
 * to sign with (`secret` is null — an unenrolled install) or nothing worth
 * signing (a path outside the allowlist).
 *
 * Mirrors `canonicalSigningString` in the api-server's requestSigning.ts
 * exactly: `METHOD\nPATH\nTIMESTAMP\nBODY_SHA256_HEX`. Any drift between the
 * two would mean every signed request fails verification, so if either side
 * changes this format, the other MUST change identically.
 */
export function computeSignatureHeaders(
  method: string,
  path: string,
  bodyText: string | undefined,
  secret: string | null,
  /**
   * The instant to stamp, on the SERVER's clock — see `lib/serverClock.ts`.
   *
   * It used to be `Date.now()` taken inside this function, off the device clock, and the server
   * refuses any stamp more than five minutes from its own. So a handset with a wrong clock — one
   * that has been off for a while, or has no SIM and therefore no network time — could not move
   * money at all, and the message it got told it to sign out and sign in again, which re-issues the
   * signing secret and does nothing whatever to the clock.
   *
   * A parameter rather than a call into the clock module, so this file stays pure: it is the half of
   * the signing contract that is compared against the server's shared vectors, and a function that
   * reads the wall clock cannot be checked against a fixed digest. That is why the vector test used
   * to assert the timestamp's SHAPE and recompute the digest separately; it can now inject the
   * vector's own timestamp and compare the real function's output directly.
   */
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
