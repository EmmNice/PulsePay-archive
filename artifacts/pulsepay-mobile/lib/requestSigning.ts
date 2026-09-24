import { Platform } from "react-native";
import { secureStore, SECURE_KEYS } from "./secureStorage";

export { computeSignatureHeaders, pathIsSigned } from "./requestSigningLogic";

const isWeb = Platform.OS === "web";

let secretCache: string | null | undefined = undefined;

export async function getStoredSigningSecret(): Promise<string | null> {
  if (isWeb) return null;
  if (secretCache !== undefined) return secretCache;
  try {
    secretCache = await secureStore.get(SECURE_KEYS.requestSigningSecret);
  } catch {
    return null;
  }
  return secretCache;
}

export async function storeSigningSecret(secret: string): Promise<void> {
  if (isWeb) return;
  try {
    await secureStore.set(SECURE_KEYS.requestSigningSecret, secret);
    secretCache = secret;
    return;
  } catch {
  }

  await new Promise((resolve) => setTimeout(resolve, 350));
  try {
    await secureStore.set(SECURE_KEYS.requestSigningSecret, secret);
    secretCache = secret;
  } catch {
  }
}

export async function clearSigningSecret(): Promise<void> {
  if (isWeb) return;
  secretCache = null;
  await secureStore.remove(SECURE_KEYS.requestSigningSecret).catch(() => {});
}
