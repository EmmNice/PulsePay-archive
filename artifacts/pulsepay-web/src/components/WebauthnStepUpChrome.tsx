import { Loader2, Fingerprint } from "lucide-react";
import { useWebauthnStepUp } from "@/hooks/useWebauthnStepUp";
import type { WebauthnScope } from "@/lib/webauthn";

/**
 * The passkey step-up UI, extracted for the one caller that has no dedicated
 * PIN component of its own to attach it to: card termination's inline
 * confirmation in `VirtualCards.tsx` (a bare 4-digit `<input>`, not
 * `PinConfirmSheet` or `PinVerifyModal`).
 *
 * Behaviourally identical to the chrome built into those two components —
 * "checking" and "prompting" states, a retry affordance on failure, nothing
 * rendered at all when unavailable — factored out here rather than
 * duplicated a third time.
 */
export function WebauthnStepUpChrome({
  scope,
  enabled,
  onAuthorized,
}: {
  scope: WebauthnScope;
  /** Gate the automatic first attempt on this — see `useWebauthnStepUp`'s `enabled` param. */
  enabled: boolean;
  onAuthorized: (nonce: string) => void;
}) {
  const webauthn = useWebauthnStepUp(scope, onAuthorized, enabled);

  if (webauthn.state === "checking") {
    return (
      <div className="flex items-center justify-center gap-2">
        <Loader2 className="w-4 h-4 animate-spin text-muted-foreground" />
        <p className="text-xs text-muted-foreground">Checking for a passkey…</p>
      </div>
    );
  }
  if (webauthn.state === "prompting") {
    return (
      <div className="flex items-center justify-center gap-2">
        <Loader2 className="w-4 h-4 animate-spin text-primary" />
        <p className="text-xs text-foreground">Confirm with your passkey…</p>
      </div>
    );
  }
  if (webauthn.state === "failed") {
    return (
      <button
        type="button"
        onClick={webauthn.retry}
        className="w-full flex items-center justify-center gap-2 rounded-xl border border-border bg-muted/50 px-3 py-2.5 hover:bg-muted transition-colors"
        data-testid="webauthn-step-up-retry"
      >
        <Fingerprint className="w-4 h-4 text-primary" />
        <span className="text-xs font-medium text-primary">Try your passkey again, or use your PIN below</span>
      </button>
    );
  }
  return null;
}
