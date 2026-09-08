/**
 * Storage for the mobile client, split by how sensitive the value is.
 *
 * ## Why the split is explicit
 *
 * `lib/api.ts` reached for `expo-secure-store` on native and `AsyncStorage` on
 * web behind a single `storage` helper, so a caller could not tell whether the
 * value it was writing would be encrypted. The session cookie and a UI
 * preference went through the same door. That is the kind of ambiguity that ends
 * with a credential in plaintext because someone reused the convenient helper.
 *
 * There are now two doors with different names:
 *
 *   • `secureStore` — hardware-backed. Android Keystore via `expo-secure-store`,
 *     iOS Keychain via the same. For anything that authenticates the customer.
 *   • `preferenceStore` — plain `AsyncStorage`. For values whose disclosure is
 *     harmless: theme, lock mode, whether the biometric prompt is preferred.
 *
 * ## The web target
 *
 * `expo-secure-store` has no web implementation. Rather than silently degrade a
 * credential to `localStorage`, `secureStore` REFUSES on web unless the caller
 * passes `allowInsecureWebFallback`, which only the development-only session
 * shim does. The production clients are the native builds; web exists so the app
 * can be opened in a browser during development, and it must not be able to
 * pretend it has a Keychain.
 *
 * ## What must never be stored at all
 *
 * The raw password, the raw transaction PIN, and any provider credential (9PSB,
 * card issuer, AWS/Bedrock, database). The PIN is submitted to the server for
 * verification and discarded; it is never persisted, and no "remember my PIN"
 * affordance exists. Provider credentials do not exist on the device in any form
 * — the backend holds them and the device never sees them.
 */
import AsyncStorage from "@react-native-async-storage/async-storage";
import { Platform } from "react-native";

/** Keys held in hardware-backed storage. Values here authenticate the customer. */
export const SECURE_KEYS = {
  /** The `connect.sid` session cookie. Bearer-equivalent — treat as a credential. */
  session: "pulsepay_session",
  /**
   * Stable per-install device identifier, sent on login so the backend can apply
   * its one-device rule and its device-recognition step-up. Not a secret in the
   * cryptographic sense, but it is an input to a security decision, so it is kept
   * out of storage a hostile app on a rooted device could read casually.
   */
  deviceId: "pulsepay_device_id",
  /**
   * The HMAC request-signing secret — see api-server/src/requestSigning.ts.
   * Issued once at login (and re-issued, replacing this value, at every
   * subsequent login/biometric-login/device-reactivation), and used to sign
   * the body of every transfer/card/vault request. Never sent to the server;
   * only its HMAC output is. Survives logout deliberately: the secret does
   * nothing without a valid session to pair it with, and clearing it on every
   * logout would force a full sign-and-verify-nothing round trip for no
   * security benefit — the same reasoning `deviceId`'s survival above uses.
   */
  requestSigningSecret: "pulsepay_req_signing_secret",
  /**
   * The bearer token pair — a 15-minute access token and a 30-day rotating refresh
   * token. See `lib/tokenStore.ts` and the api-server's bearerTokens.ts.
   *
   * Stored as ONE value holding both, not two keys. A half-written pair is a real
   * failure mode on a phone: the process can be killed between two writes, and an
   * access token persisted without its refresh token works for fifteen minutes and
   * then signs the customer out with nothing to recover from. One key makes that
   * impossible rather than unlikely.
   *
   * Unlike `requestSigningSecret` and `deviceId` above, this does NOT survive logout.
   * Those two are useless without a session; this one IS a session, and a refresh
   * token left behind after "sign out" would let the next launch silently sign the
   * customer back in.
   */
  bearerTokens: "pulsepay_bearer_tokens",
} as const;

/** Keys held in ordinary storage. Disclosure of these is harmless. */
export const PREFERENCE_KEYS = {
  /** Whether the customer prefers the biometric prompt. NOT a grant of access. */
  biometricPreferred: "pulsepay_biometric_enabled",
  /**
   * Whether THIS install has enrolled Face ID / fingerprint to approve the
   * TRANSACTION PIN (transfers, card funding, card reveal, card termination).
   *
   * A separate flag from `biometricPreferred` above, which is about unlocking the
   * app. This one answers "should the PIN screen offer a Face ID button at all" —
   * and it is deliberately just a hint: the real credential lives behind
   * `requireAuthentication: true` in the Keychain, and reading THAT is what
   * actually requires the biometric. This flag exists so answering "should we
   * offer the button" does not itself have to raise an OS prompt.
   */
  txnBiometricEnrolled: "pulsepay_txn_biometric_enrolled",
  /** Lock timing choice: immediately | 1min | 5min | 15min | 30min | never. */
  lockMode: "pulsepay_lock_mode",
  /**
   * Set when a session expiry signed the customer out, consumed after the next
   * successful sign-in to start Fin on a fresh conversation.
   *
   * Persisted rather than held in memory because the process often does not survive
   * the gap — a customer whose session expires typically closes the app and comes
   * back later. See `lib/sessionExpiry.ts` for why the reset cannot happen at the
   * moment of expiry (the session is the thing that stopped being accepted).
   */
  finFreshThreadPending: "pulsepay_fin_fresh_thread_pending",
  /**
   * Wall-clock time the app last left the foreground, for measuring how long the customer was
   * away before deciding whether Fin should start a new conversation.
   *
   * ## Why this is separate from `backgroundedAt`
   *
   * `backgroundedAt` belongs to the app lock, which CLEARS it as soon as it has decided whether
   * to lock. Reading it for a second purpose would be a race against that clear, and would tie
   * the assistant's behaviour to whether the customer happens to have a lock configured at all —
   * somebody with the lock switched off would silently never get a fresh thread.
   *
   * Persisted rather than held in memory for the same reason `backgroundedAt` is: the process
   * often does not survive the gap. An in-memory timer stops when the OS suspends the app, which
   * is exactly the case being measured.
   */
  finAwaySince: "pulsepay_fin_away_since",
  /**
   * Wall-clock time the app was last backgrounded, as an epoch millisecond
   * string. Persisted rather than held in memory precisely so that killing the
   * app cannot reset a timed lock.
   */
  backgroundedAt: "pulsepay_lock_hidden_at",
  /**
   * Whether the customer has hidden their wallet balance with the eye toggle.
   *
   * A preference, not a credential: it conceals a figure from someone glancing at the
   * screen and grants nothing. The balance itself is fetched and authorised exactly the
   * same either way, so this belongs on this side of the door.
   *
   * `@`-prefixed unlike its neighbours because that is the key it was specified with, and
   * a storage key is a compatibility surface — renaming it later would silently reset the
   * preference for everyone who had set it. See lib/balanceVisibility.ts.
   */
  hideBalance: "@pulsepay_hide_balance",
} as const;

export class InsecureStorageError extends Error {
  constructor(key: string) {
    super(
      `Refusing to store "${key}" without hardware-backed storage. ` +
        `expo-secure-store has no web implementation; use a native build.`,
    );
    this.name = "InsecureStorageError";
  }
}

const isWeb = Platform.OS === "web";

/**
 * Hardware-backed storage. Android Keystore / iOS Keychain.
 *
 * `expo-secure-store` is imported dynamically so that the web bundle does not
 * pull in a native module it cannot use.
 */
export const secureStore = {
  async get(key: string, opts: { allowInsecureWebFallback?: boolean } = {}): Promise<string | null> {
    if (isWeb) {
      if (!opts.allowInsecureWebFallback) throw new InsecureStorageError(key);
      return AsyncStorage.getItem(key);
    }
    const SecureStore = await import("expo-secure-store");
    return SecureStore.getItemAsync(key);
  },

  async set(key: string, value: string, opts: { allowInsecureWebFallback?: boolean } = {}): Promise<void> {
    if (isWeb) {
      if (!opts.allowInsecureWebFallback) throw new InsecureStorageError(key);
      await AsyncStorage.setItem(key, value);
      return;
    }
    const SecureStore = await import("expo-secure-store");
    /*
     * WHEN_UNLOCKED_THIS_DEVICE_ONLY: the session must not travel to another
     * device in an iCloud Keychain backup, and must not be readable while the
     * handset is locked.
     */
    await SecureStore.setItemAsync(key, value, {
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
  },

  async remove(key: string, opts: { allowInsecureWebFallback?: boolean } = {}): Promise<void> {
    if (isWeb) {
      if (!opts.allowInsecureWebFallback) throw new InsecureStorageError(key);
      await AsyncStorage.removeItem(key);
      return;
    }
    const SecureStore = await import("expo-secure-store");
    await SecureStore.deleteItemAsync(key);
  },
};

/** Ordinary storage for non-sensitive preferences. */
export const preferenceStore = {
  get: (key: string) => AsyncStorage.getItem(key),
  set: (key: string, value: string) => AsyncStorage.setItem(key, value),
  remove: (key: string) => AsyncStorage.removeItem(key),
};

/**
 * Clear everything that identifies the signed-in customer, on logout.
 *
 * The device id deliberately SURVIVES. Clearing it would present the next login
 * as coming from an unrecognised device and trigger an OTP step-up on every
 * sign-in, which trains customers to approve step-ups without reading them. The
 * web app keeps the same key for the same reason (`PERSISTENT_KEYS` in
 * `use-auth.ts`).
 */
export async function clearCustomerSession(): Promise<void> {
  const opts = { allowInsecureWebFallback: isWeb };
  await secureStore.remove(SECURE_KEYS.session, opts).catch(() => {});
  /*
   * The bearer pair goes with the cookie, always.
   *
   * Leaving it would make "sign out" cosmetic: the refresh token is independent of
   * the session cookie, so the next request would mint a new access token, rebuild a
   * session server-side and carry on. The server revokes the family on logout too —
   * both halves, because either one alone leaves a way back in.
   */
  await secureStore.remove(SECURE_KEYS.bearerTokens, opts).catch(() => {});
  await preferenceStore.remove(PREFERENCE_KEYS.backgroundedAt).catch(() => {});
}
