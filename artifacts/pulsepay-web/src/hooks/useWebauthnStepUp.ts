import { useCallback, useEffect, useRef, useState } from "react";
import {
  attemptWebauthnAuthorization,
  fetchWebauthnStatus,
  isWebauthnSupported,
  type WebauthnScope,
} from "@/lib/webauthn";

export type WebauthnStepUpState = "idle" | "checking" | "prompting" | "succeeded" | "unavailable" | "failed";

/**
 * Try a passkey step-up for one scoped money-moving action, automatically,
 * once, with the transaction PIN always reachable underneath as the fallback.
 *
 * The mirror of mobile's `useTxnBiometricStepUp` — see that hook's docblock
 * for the reasoning behind "attempt automatically" and "deliver the result
 * through a callback rather than component state" (a single-use grant nonce
 * has no correct way to sit in state waiting to be read).
 *
 * `unavailable` covers both "this browser has no WebAuthn support" and "this
 * account has not registered a passkey" — the UI reaction to both is
 * identical (show the PIN pad with no passkey chrome at all), so they are not
 * told apart here. `failed` means an attempt actually happened and did not
 * succeed, which is worth a retry affordance because there IS a credential.
 */
export function useWebauthnStepUp(
  scope: WebauthnScope,
  onAuthorized?: (nonce: string) => void,
  /**
   * Whether the automatic first attempt should fire at all. Defaults to true
   * for callers that mount this hook's owning component only when the prompt
   * is actually visible (e.g. `{step === "pin" && <PinVerifyModal ... />}`).
   *
   * Some callers (`PinConfirmSheet`) are declared once and rendered
   * unconditionally, toggling only an `open` prop — the component's hooks
   * still run on every parent render regardless of `open`, so without this
   * flag the automatic attempt (and its OS-level passkey prompt) would fire
   * the instant the PARENT PAGE mounts, not when the sheet actually opens.
   */
  enabled: boolean = true,
): { state: WebauthnStepUpState; retry: () => void } {
  const [state, setState] = useState<WebauthnStepUpState>("idle");
  const attempted = useRef(false);
  const onAuthorizedRef = useRef(onAuthorized);
  onAuthorizedRef.current = onAuthorized;

  const attempt = useCallback(async () => {
    setState("checking");
    try {
      if (!isWebauthnSupported()) {
        setState("unavailable");
        return;
      }
      const status = await fetchWebauthnStatus().catch(() => ({ enrolled: false }) as any);
      if (!status.enrolled) {
        setState("unavailable");
        return;
      }
      setState("prompting");
      const result = await attemptWebauthnAuthorization(scope);
      if (result.ok) {
        setState("succeeded");
        onAuthorizedRef.current?.(result.nonce);
        return;
      }
      setState("failed");
    } catch {
      setState("failed");
    }
  }, [scope]);

  useEffect(() => {
    if (!enabled) return;
    if (attempted.current) return;
    attempted.current = true;
    void attempt();
  }, [enabled, attempt]);

  /*
   * Reset the one-shot guard when `enabled` goes false→true again — e.g. the
   * sheet is closed and reopened for a second action in the same page
   * lifetime. Without this, only the FIRST time the sheet ever opened would
   * get an automatic passkey attempt.
   */
  useEffect(() => {
    if (!enabled) attempted.current = false;
  }, [enabled]);

  const retry = useCallback(() => {
    void attempt();
  }, [attempt]);

  return { state, retry };
}
