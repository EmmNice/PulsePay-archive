import AsyncStorage from "@react-native-async-storage/async-storage";
import { Platform } from "react-native";

export const SECURE_KEYS = {
  session: "pulsepay_session",
  deviceId: "pulsepay_device_id",
  requestSigningSecret: "pulsepay_req_signing_secret",
  bearerTokens: "pulsepay_bearer_tokens",
  rememberedUser: "pulsepay_remembered_user",
} as const;

export const PREFERENCE_KEYS = {
  biometricPreferred: "pulsepay_biometric_enabled",
  txnBiometricEnrolled: "pulsepay_txn_biometric_enrolled",
  lockMode: "pulsepay_lock_mode",
  finFreshThreadPending: "pulsepay_fin_fresh_thread_pending",
  finAwaySince: "pulsepay_fin_away_since",
  backgroundedAt: "pulsepay_lock_hidden_at",
  hideBalance: "@pulsepay_hide_balance",
  activeCardIssuance: "@pulsepay_active_card_issuance_v1",
  finVoice: "@pulsepay_fin_voice",
  /** "0" = the customer turned screenshot blocking off. Anything else (or unset) = on. */
  blockScreenshots: "@pulsepay_block_screenshots",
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

export const preferenceStore = {
  get: (key: string) => AsyncStorage.getItem(key),
  set: (key: string, value: string) => AsyncStorage.setItem(key, value),
  remove: (key: string) => AsyncStorage.removeItem(key),
};

export async function clearCustomerSession(): Promise<void> {
  const opts = { allowInsecureWebFallback: isWeb };
  await secureStore.remove(SECURE_KEYS.session, opts).catch(() => {});
  await secureStore.remove(SECURE_KEYS.bearerTokens, opts).catch(() => {});
  await secureStore.remove(SECURE_KEYS.rememberedUser, opts).catch(() => {});
  // The app passcode belongs to this sign-in; the next person to sign in sets their own.
  await secureStore.remove("pulsepay_app_passcode", opts).catch(() => {});
  await preferenceStore.remove(PREFERENCE_KEYS.backgroundedAt).catch(() => {});
  await preferenceStore.remove(PREFERENCE_KEYS.activeCardIssuance).catch(() => {});
}
