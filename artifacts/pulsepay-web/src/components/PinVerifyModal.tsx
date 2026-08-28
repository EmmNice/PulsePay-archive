import { useState, useRef, useEffect } from "react";
import { useLocation } from "wouter";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Lock, Loader2, Eye, EyeOff, AlertCircle } from "lucide-react";
import { AccountLockedModal } from "./AccountLockedModal";
import { cn } from "@/lib/utils";
import { WebauthnStepUpChrome } from "@/components/WebauthnStepUpChrome";
import type { WebauthnScope } from "@/lib/webauthn";

interface PinVerifyModalProps {
  open: boolean;
  onClose: () => void;
  onVerified: (pin: string) => void;
  loading?: boolean;
  title?: string;
  description?: string;
  attemptsLeft?: number | null;
  pinError?: string | null;
  lockedUntil?: string | null;
  isLocked?: boolean;
  /**
   * Which action this authorises, for passkey step-up. When set, a passkey
   * assertion is attempted automatically before the PIN grid is usable — see
   * `useWebauthnStepUp`. Omitted entirely means this modal behaves exactly as
   * it did before this feature existed: PIN entry only.
   */
  webauthnScope?: WebauthnScope;
  /**
   * Called with the grant nonce on a successful passkey step-up, INSTEAD of
   * `onVerified`. The caller sends this nonce as `webauthnAuthorization`
   * alongside the same request it would otherwise send `pin` on.
   */
  onWebauthnAuthorized?: (nonce: string) => void;
}

function PinInput({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (v: string) => void;
  disabled?: boolean;
}) {
  const refs = [
    useRef<HTMLInputElement>(null),
    useRef<HTMLInputElement>(null),
    useRef<HTMLInputElement>(null),
    useRef<HTMLInputElement>(null),
  ];
  const [show, setShow] = useState(false);

  useEffect(() => {
    refs[0].current?.focus();
  }, []);

  const handleChange = (idx: number, char: string) => {
    if (!/^\d?$/.test(char)) return;
    const arr = value.split("");
    arr[idx] = char;
    const next = arr.join("").slice(0, 4);
    onChange(next);
    if (char && idx < 3) refs[idx + 1].current?.focus();
  };

  const handleKey = (idx: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Backspace") {
      if (!value[idx] && idx > 0) refs[idx - 1].current?.focus();
      const arr = value.split("");
      arr[idx] = "";
      onChange(arr.join(""));
    }
  };

  return (
    <div className="flex flex-col items-center gap-4">
      <div className="flex gap-3">
        {[0, 1, 2, 3].map((idx) => (
          <input
            key={idx}
            ref={refs[idx]}
            type={show ? "text" : "password"}
            inputMode="numeric"
            maxLength={1}
            value={value[idx] || ""}
            onChange={(e) => handleChange(idx, e.target.value)}
            onKeyDown={(e) => handleKey(idx, e)}
            disabled={disabled}
            className="w-14 h-14 text-center text-2xl font-bold border-2 rounded-2xl bg-muted focus:border-primary focus:bg-background outline-none transition-all disabled:opacity-50"
            data-testid={`input-verify-pin-${idx}`}
          />
        ))}
      </div>
      <button
        type="button"
        onClick={() => setShow((s) => !s)}
        className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground transition-colors"
      >
        {show ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
        {show ? "Hide" : "Show"} PIN
      </button>
    </div>
  );
}

export function PinVerifyModal({
  open,
  onClose,
  onVerified,
  loading,
  title = "Confirm Transfer",
  description,
  attemptsLeft,
  pinError,
  lockedUntil,
  isLocked,
  webauthnScope,
  onWebauthnAuthorized,
}: PinVerifyModalProps) {
  const [, navigate] = useLocation();
  const [pin, setPin] = useState("");
  const [showLocked, setShowLocked] = useState(false);

  useEffect(() => {
    if (!open) setPin("");
  }, [open]);

  useEffect(() => {
    if (isLocked) setShowLocked(true);
  }, [isLocked]);

  const handleSubmit = () => {
    if (pin.length !== 4 || loading) return;
    onVerified(pin);
  };

  const getAttemptsWarning = () => {
    if (attemptsLeft === null || attemptsLeft === undefined) return null;
    if (attemptsLeft <= 0) return null;
    if (attemptsLeft === 1) return "1 attempt remaining before your account is locked for 24 hours!";
    if (attemptsLeft <= 2) return `${attemptsLeft} attempts remaining before account lockout.`;
    return null;
  };

  const attemptsWarning = getAttemptsWarning();

  return (
    <>
      <Dialog open={open && !showLocked} onOpenChange={(v) => { if (!v) onClose(); }}>
        <DialogContent className="max-w-sm mx-auto rounded-3xl border-0 shadow-2xl p-0 overflow-hidden">
          {/* Header */}
          <div className="bg-primary-fill px-6 pt-8 pb-10 text-primary-foreground text-center">
            <div className="w-16 h-16 bg-white/20 rounded-2xl flex items-center justify-center mx-auto mb-4">
              <Lock className="w-9 h-9" />
            </div>
            <DialogHeader>
              <DialogTitle className="text-primary-foreground text-xl font-bold text-center">
                {title}
              </DialogTitle>
            </DialogHeader>
            {description && (
              <p className="text-primary-foreground/80 text-sm mt-2">{description}</p>
            )}
          </div>

          <div className="px-6 py-6 space-y-5 -mt-4 bg-card rounded-t-3xl">
            {/*
              Passkey step-up. "unavailable" renders nothing (via
              WebauthnStepUpChrome), so a customer who never registered a
              passkey sees exactly the PIN grid this modal always had.
            */}
            {webauthnScope && (
              <div className="-mb-1">
                <WebauthnStepUpChrome
                  scope={webauthnScope}
                  enabled={open}
                  onAuthorized={onWebauthnAuthorized ?? (() => {})}
                />
              </div>
            )}

            <p className="text-center text-sm text-muted-foreground">
              Enter your 4-digit Transfer PIN to confirm
            </p>

            <PinInput value={pin} onChange={setPin} disabled={loading} />

            {pinError && !attemptsWarning && (
              <div className="flex items-center gap-2 bg-destructive/10 border border-destructive/20 rounded-xl px-3 py-2">
                <AlertCircle className="w-4 h-4 text-destructive shrink-0" />
                <p className="text-sm text-destructive">{pinError}</p>
              </div>
            )}

            {attemptsWarning && (
              <div className={cn(
                "flex items-start gap-2 rounded-xl px-3 py-2 border",
                "bg-warning-surface border-warning/30",
              )}>
                <AlertCircle className="w-4 h-4 text-warning shrink-0 mt-0.5" />
                <p className="text-sm text-warning">{attemptsWarning}</p>
              </div>
            )}

            <div className="space-y-2">
              <Button
                className="w-full rounded-xl h-12 gap-2"
                onClick={handleSubmit}
                disabled={pin.length !== 4 || loading}
                data-testid="button-verify-pin-submit"
              >
                {loading && <Loader2 className="w-4 h-4 animate-spin" />}
                {loading ? "Processing…" : "Confirm"}
              </Button>
              <Button variant="ghost" className="w-full rounded-xl" onClick={onClose} disabled={loading}>
                Cancel
              </Button>
            </div>

            {/*
              SPA navigation, not a raw <a href>.
              A plain anchor triggers a full page load, which tears down the
              running app and remounts it. /support is a ProtectedRoute, so on the
              fresh mount it renders before the auth query has resolved and bounces
              the customer to the login screen — from the middle of a payment. The
              modal is closed first so the customer is not left with a dialog open
              behind the page they land on.
            */}
            <p className="text-center text-xs text-muted-foreground">
              Forgot your PIN?{" "}
              <button
                type="button"
                onClick={() => { onClose(); navigate("/support"); }}
                className="text-primary hover:underline"
                data-testid="link-pin-contact-support"
              >
                Contact support
              </button>
            </p>
          </div>
        </DialogContent>
      </Dialog>

      <AccountLockedModal
        open={showLocked}
        onClose={() => { setShowLocked(false); onClose(); }}
        lockedUntil={lockedUntil ?? undefined}
      />
    </>
  );
}
