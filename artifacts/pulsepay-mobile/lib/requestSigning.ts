/**
 * HMAC request signing — Keychain/Keystore access, on top of the pure logic in
 * `requestSigningLogic.ts` (which see for the cryptography and the endpoint
 * allowlist, and for why the two are split).
 *
 * ## What this buys, concretely
 *
 * The session cookie is bearer-equivalent: anything that can attach it to a
 * request can act as the customer. Certificate pinning (`lib/appHardening.ts`)
 * stops a network intermediary from reading or altering that cookie in
 * transit. This module stops something narrower and complementary: even a
 * party that somehow has the cookie — a compromised proxy the customer was
 * tricked into trusting, a bug elsewhere that leaked it — cannot construct a
 * valid signed request for a money-moving endpoint without ALSO holding this
 * device's signing secret, which never travels over the wire and is stored
 * the same way the biometric payment token is: behind the OS Keychain /
 * Keystore.
 *
 * ## Where the secret comes from
 *
 * The server issues it at the same moment it binds a device — login, biometric
 * login, device reactivation — and returns it exactly once, as
 * `requestSigningSecret` in that response body. This module's job is entirely
 * "hold it and use it"; enrolment is the server's decision, made in
 * `AuthContext.tsx`'s login/reactivate handlers.
 *
 * ## Why this fails open, matching the server
 *
 * If nothing is stored — an install that predates this feature, or a device
 * whose secret write failed — requests simply go out unsigned, exactly as
 * they always have. The server's `requireSignedRequestIfEnrolled` accepts
 * that for an account with no secret enrolled (see its docblock). Signing is
 * additive: turning it off, deliberately or by accident, must never be the
 * reason a customer cannot move their own money.
 */
import { Platform } from "react-native";
import { secureStore, SECURE_KEYS } from "./secureStorage";

export { computeSignatureHeaders, pathIsSigned } from "./requestSigningLogic";

const isWeb = Platform.OS === "web";

/*
 * In-memory copy of the signing secret, for the same reason the session and
 * device id are cached in lib/api.ts: `apiFetch` reads it on every money-moving
 * request, and on native each read is a Keystore hop. `undefined` = not loaded,
 * `null` = loaded and absent. Kept authoritative by storeSigningSecret and
 * clearSigningSecret below.
 */
let secretCache: string | null | undefined = undefined;

export async function getStoredSigningSecret(): Promise<string | null> {
  if (isWeb) return null; // No Keychain on web; web is a development target only.
  if (secretCache !== undefined) return secretCache;
  try {
    secretCache = await secureStore.get(SECURE_KEYS.requestSigningSecret);
  } catch {
    // Do not cache a transient failure as a permanent "no secret".
    return null;
  }
  return secretCache;
}

/**
 * Store a secret issued by the server. Called once per login/reactivation.
 *
 * ## Why this retries the write
 *
 * The Android Keystore is not always ready the instant a login completes — the
 * first write after process start, or one racing another SecureStore access, can
 * throw transiently. The old version caught that once and gave up, and because the
 * SERVER had already enrolled the account (it issues the secret at the same moment
 * it binds the device), the result was the worst possible split: the account is
 * "enrolled" but this device holds no secret, so EVERY money-moving request goes
 * out unsigned and comes back "This request could not be verified." — permanently,
 * with no way for the customer to recover except signing in again and hoping the
 * write lands that time. That is the same flaky-Keystore failure the biometric
 * token store was hardened against; this hardens the twin.
 *
 * One retry after a short pause turns the common transient case into a success.
 * If it still fails, the behaviour is unchanged from before — the request goes out
 * unsigned, which the server's fail-open middleware accepts for an unenrolled
 * account and re-login will put right — so this never fails the login that already
 * succeeded.
 */
export async function storeSigningSecret(secret: string): Promise<void> {
  if (isWeb) return;
  try {
    await secureStore.set(SECURE_KEYS.requestSigningSecret, secret);
    secretCache = secret;
    return;
  } catch {
    // Fall through to a single retry — see the docblock.
  }

  await new Promise((resolve) => setTimeout(resolve, 350));
  try {
    await secureStore.set(SECURE_KEYS.requestSigningSecret, secret);
    secretCache = secret;
  } catch {
    // Still no good: leave the cache untouched (undefined stays "not loaded", so a
    // later getStoredSigningSecret will re-read the Keystore rather than trust a
    // stale in-memory copy) and let the request go out unsigned.
  }
}

export async function clearSigningSecret(): Promise<void> {
  if (isWeb) return;
  secretCache = null;
  await secureStore.remove(SECURE_KEYS.requestSigningSecret).catch(() => {});
}
