import { useCallback, useEffect, useRef, useState } from "react";
import {
  attemptWebauthnAuthorization,
  fetchWebauthnStatus,
  isWebauthnSupported,
  type WebauthnScope,
} from "@/lib/webauthn";

export type WebauthnStepUpState = "idle" | "checking" | "prompting" | "succeeded" | "unavailable" | "failed";

export function useWebauthnStepUp(
  scope: WebauthnScope,
  onAuthorized?: (nonce: string) => void,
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

  useEffect(() => {
    if (!enabled) attempted.current = false;
  }, [enabled]);

  const retry = useCallback(() => {
    void attempt();
  }, [attempt]);

  return { state, retry };
}
