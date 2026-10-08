export const AUTH_EPOCH_KEY = "pulsepay_auth_epoch";

/** Announces a principal change to other tabs. Storage events never fire in the writing tab. */
export function announceAuthTransition(): string {
  const value = `${Date.now().toString(36)}-${crypto.randomUUID?.() ?? Math.random().toString(36).slice(2)}`;
  try { localStorage.setItem(AUTH_EPOCH_KEY, value); } catch {}
  return value;
}

export function onForeignAuthTransition(
  listener: () => void,
  target: Pick<Window, "addEventListener" | "removeEventListener"> = window,
): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === AUTH_EPOCH_KEY && event.newValue) listener();
  };
  target.addEventListener("storage", onStorage as EventListener);
  return () => target.removeEventListener("storage", onStorage as EventListener);
}
