/**
 * A harness-only, in-memory stand-in for `lib/secureStorage.ts`.
 *
 * ## Why
 *
 * The real module reaches for `expo-secure-store` (Keychain / Android Keystore),
 * which depends on `expo-modules-core` and therefore on `TurboModuleRegistry` — the
 * native module bridge, which `react-native-web` does not implement. Even though
 * every call is behind a dynamic `import()`, esbuild's dependency scan follows those
 * too, so the whole graph fails to build.
 *
 * `ThemeContext` reads the persisted appearance preference through this module, and
 * `useColors` reads `ThemeContext` — so without a substitute nothing that calls
 * `useColors` can render at all, which is every component worth looking at.
 *
 * ## Why this is a safe substitution
 *
 * Storage is not what the harness verifies. The real module's job — refusing to put
 * a credential anywhere that is not hardware-backed — is a security property
 * asserted by its own unit tests and by the fact that it THROWS on web
 * (`InsecureStorageError`). Here a Map stands in, so `ThemeProvider` resolves its
 * preference and renders. Nothing security-relevant is being exercised or claimed.
 *
 * IMPORTANT: never imported by the app. Wired only through the Vite alias in
 * `.harness/vite.config.ts`.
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
