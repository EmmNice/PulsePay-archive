import { useEffect, useState } from "react";
import { KeyRound, Fingerprint, Loader2, ShieldCheck, AlertTriangle } from "lucide-react";

import { Layout } from "@/components/Layout";
import { Button } from "@/components/ui/button";
import { PinConfirmSheet } from "@/components/PinConfirmSheet";
import {
  fetchWebauthnStatus,
  registerWebauthnCredential,
  revokeWebauthnCredential,
  isWebauthnSupported,
  type WebauthnStatus,
} from "@/lib/webauthn";
import { formatRelative } from "@/lib/format";

/**
 * Register or revoke the passkey that authorises the transaction PIN on this
 * browser — the web equivalent of mobile's "Face ID / fingerprint for
 * payments" security row.
 *
 * ## Why registering goes through a PIN prompt on THIS screen
 *
 * The server requires the current transaction PIN before it will register a
 * passkey (see `webauthn.ts`'s docblock) — a shortcut to the PIN has to be
 * created by someone who already knows it. `PinConfirmSheet` is reused here
 * for exactly that reason: it is already the component that collects a PIN and
 * hands it to a caller without verifying it locally, which is precisely what
 * registration needs.
 */
export function PasskeyScreen({ onBack }: { onBack: () => void }) {
  const [status, setStatus] = useState<WebauthnStatus | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(true);
  const [showPinPrompt, setShowPinPrompt] = useState(false);
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinAttemptsLeft, setPinAttemptsLeft] = useState<number | null>(null);
  const [registering, setRegistering] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const [justRegistered, setJustRegistered] = useState(false);
  const supported = isWebauthnSupported();

  const loadStatus = async () => {
    setLoadingStatus(true);
    try {
      setStatus(await fetchWebauthnStatus());
    } catch {
      setStatus({ enrolled: false, deviceLabel: null, registeredAt: null });
    } finally {
      setLoadingStatus(false);
    }
  };

  useEffect(() => {
    void loadStatus();
  }, []);

  const submitPin = async (pin: string) => {
    setRegistering(true);
    setPinError(null);
    try {
      const result = await registerWebauthnCredential(pin);
      if (result.ok) {
        setShowPinPrompt(false);
        setJustRegistered(true);
        await loadStatus();
        return;
      }
      if (result.reason === "pin_gate") {
        setPinAttemptsLeft(result.attemptsLeft ?? null);
        setPinError(result.message ?? "Incorrect transaction PIN.");
        return;
      }
      // "unsupported" and "cancelled"/"refused" both close the sheet: there is
      // nothing retryable about a browser that lacks WebAuthn, and a cancelled
      // OS ceremony is the customer's own choice, not a PIN problem.
      setShowPinPrompt(false);
    } finally {
      setRegistering(false);
    }
  };

  const handleRevoke = async () => {
    setRevoking(true);
    try {
      await revokeWebauthnCredential();
      setJustRegistered(false);
      await loadStatus();
    } finally {
      setRevoking(false);
    }
  };

  return (
    <Layout onBack={onBack}>
      <div className="max-w-md mx-auto pb-10">
        <div className="flex items-center gap-3 px-1 pt-2 pb-6">
          <h1 className="text-lg font-bold text-foreground">Passkey for payments</h1>
        </div>

        <div className="flex flex-col items-center py-6">
          <div className="w-24 h-24 rounded-3xl bg-primary/10 flex items-center justify-center mb-5">
            <Fingerprint className="w-12 h-12 text-primary" />
          </div>
          <p className="text-xl font-bold text-foreground mb-2 text-center">
            Skip typing your transaction PIN
          </p>
          <p className="text-sm text-muted-foreground text-center max-w-xs leading-relaxed">
            Register this browser's passkey — Windows Hello, Touch ID, or a security
            key — to confirm transfers, card funding, card reveal and card
            termination without typing your 4-digit PIN each time.
          </p>
        </div>

        {!supported ? (
          <div className="rounded-2xl border border-border/50 bg-card px-5 py-4">
            <div className="flex items-start gap-3">
              <AlertTriangle className="w-5 h-5 text-warning shrink-0 mt-0.5" />
              <div>
                <p className="text-sm font-semibold text-foreground">Not available in this browser</p>
                <p className="text-xs text-muted-foreground mt-1 leading-relaxed">
                  Your transaction PIN still works exactly as before — nothing about
                  paying is affected.
                </p>
              </div>
            </div>
          </div>
        ) : loadingStatus ? (
          <div className="flex justify-center py-6">
            <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
          </div>
        ) : status?.enrolled ? (
          <div className="space-y-4">
            <div className="rounded-2xl border border-success/30 bg-success-surface px-5 py-4">
              <div className="flex items-start gap-3">
                <ShieldCheck className="w-5 h-5 text-success shrink-0 mt-0.5" />
                <div>
                  <p className="text-sm font-semibold text-foreground">
                    {status.deviceLabel ?? "A passkey"} is registered
                  </p>
                  {status.registeredAt && (
                    <p className="text-xs text-muted-foreground mt-1">
                      Registered {formatRelative(status.registeredAt)}
                    </p>
                  )}
                </div>
              </div>
            </div>
            <Button variant="outline" block className="text-destructive" onClick={handleRevoke} disabled={revoking}>
              {revoking ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : null}
              Turn off passkey step-up
            </Button>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="rounded-2xl border border-border/50 bg-card px-5 py-4">
              <div className="flex items-start gap-3">
                <KeyRound className="w-5 h-5 text-muted-foreground shrink-0 mt-0.5" />
                <div>
                  <p className="text-sm font-semibold text-foreground">No passkey registered</p>
                  <p className="text-xs text-muted-foreground mt-1 leading-relaxed">
                    Registering requires your current transaction PIN — a shortcut to
                    the PIN has to be created by someone who already knows it.
                  </p>
                </div>
              </div>
            </div>
            <Button block onClick={() => { setPinError(null); setShowPinPrompt(true); }}>
              Register a passkey
            </Button>
          </div>
        )}

        {justRegistered && (
          <div className="mt-4 rounded-2xl bg-primary/5 border border-primary/20 px-5 py-4">
            <p className="text-sm font-semibold text-primary mb-1">Passkey registered</p>
            <p className="text-xs text-muted-foreground">
              You'll be offered it first on transfers, card funding, card reveal and
              card termination — your transaction PIN always still works.
            </p>
          </div>
        )}
      </div>

      <PinConfirmSheet
        open={showPinPrompt}
        title="Confirm with your transaction PIN"
        summary="Register a passkey for this browser."
        note="This proves you know your current transaction PIN before it can be replaced with a passkey shortcut."
        confirming={registering}
        error={pinError}
        attemptsLeft={pinAttemptsLeft}
        onConfirm={submitPin}
        onCancel={() => setShowPinPrompt(false)}
      />
    </Layout>
  );
}
