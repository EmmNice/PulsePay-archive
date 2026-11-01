/**
 * Harness-only, in-memory stand-in for `lib/secureStorage.ts`.
 *
 * `expo-secure-store` needs `TurboModuleRegistry`, which react-native-web lacks, and esbuild follows
 * the dynamic imports too. `ThemeContext` (and so `useColors`) reads through this module, so without
 * a stub nothing renders. The real module's hardware-backed storage rule is covered by its own tests.
 *
 * Never imported by the app; wired only through the Vite alias in `.harness/vite.config.ts`.
 */

const memory = new Map<string, string>();

export const SECURE_KEYS = {
  session: "pulsepay_session",
  deviceId: "pulsepay_device_id",
} as const;

export const PREFERENCE_KEYS = {
  biometricPreferred: "pulsepay_biometric_enabled",
  lockMode: "pulsepay_lock_mode",
  backgroundedAt: "pulsepay_lock_hidden_at",
} as const;

export class InsecureStorageError extends Error {
  constructor(key: string) {
    super(`harness stub: refusing to store "${key}"`);
    this.name = "InsecureStorageError";
  }
}

export const secureStore = {
  async get(key: string) {
    return memory.get(key) ?? null;
  },
  async set(key: string, value: string) {
    memory.set(key, value);
  },
  async remove(key: string) {
    memory.delete(key);
  },
};

export const preferenceStore = {
  async get(key: string) {
    return memory.get(key) ?? null;
  },
  async set(key: string, value: string) {
    memory.set(key, value);
  },
  async remove(key: string) {
    memory.delete(key);
  },
};

export async function clearCustomerSession(): Promise<void> {
  memory.clear();
}
