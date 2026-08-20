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

export async function getStoredSigningSecret(): Promise<string | null> {
  if (isWeb) return null; // No Keychain on web; web is a development target only.
  try {
    return await secureStore.get(SECURE_KEYS.requestSigningSecret);
  } catch {
    return null;
  }
}

/** Store a secret issued by the server. Called once per login/reactivation. */
export async function storeSigningSecret(secret: string): Promise<void> {
  if (isWeb) return;
  try {
    await secureStore.set(SECURE_KEYS.requestSigningSecret, secret);
  } catch {
    // Best-effort: a write failure here means requests simply go out unsigned,
    // which is the fail-open direction — not a reason to fail the login that
    // already succeeded.
  }
}

export async function clearSigningSecret(): Promise<void> {
  if (isWeb) return;
  await secureStore.remove(SECURE_KEYS.requestSigningSecret).catch(() => {});
}
