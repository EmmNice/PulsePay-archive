import { useEffect, useState } from "react";
import { Loader2, ShieldCheck, X } from "lucide-react";
import { WebauthnStepUpChrome } from "@/components/WebauthnStepUpChrome";
import type { WebauthnScope } from "@/lib/webauthn";

export function PinConfirmSheet({
  open,
  title = "Confirm with your transaction PIN",
  summary,
  note,
  confirming,
  error,
  attemptsLeft,
  onConfirm,
  onCancel,
  webauthnScope,
  onWebauthnAuthorized,
}: {
  open: boolean;
  title?: string;
  summary: string;
  note?: string;
  confirming?: boolean;
  error?: string | null;
  attemptsLeft?: number | null;
  onConfirm: (pin: string) => void;
  onCancel: () => void;
  webauthnScope?: WebauthnScope;
  onWebauthnAuthorized?: (nonce: string) => void;
}) {
  const [digits, setDigits] = useState<string[]>([]);

  useEffect(() => {
    if (open) setDigits([]);
  }, [open]);
  useEffect(() => {
    if (error) setDigits([]);
  }, [error]);

  if (!open) return null;

  const press = (d: string) => {
    if (confirming) return;
    const next = [...digits, d];
    setDigits(next);
    if (next.length === 4) onConfirm(next.join(""));
  };

  const pad = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "", "0", "⌫"];

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-testid="pin-confirm-sheet"
    >
      <div className="w-full sm:max-w-sm bg-card border-t sm:border border-border rounded-t-3xl sm:rounded-3xl p-6 pb-8 shadow-2xl">
        <div className="flex items-start justify-between mb-4">
          <div className="w-11 h-11 rounded-2xl bg-primary/10 flex items-center justify-center">
            <ShieldCheck className="w-5 h-5 text-primary" />
          </div>
          <button
            onClick={onCancel}
            disabled={confirming}
            className="w-9 h-9 rounded-xl flex items-center justify-center hover:bg-muted active:scale-95 transition-all disabled:opacity-40"
            aria-label="Cancel"
            data-testid="pin-confirm-cancel"
          >
            <X className="w-4 h-4 text-muted-foreground" />
          </button>
        </div>

        {}
        <h2 className="text-base font-bold text-foreground">{title}</h2>
        <p className="text-sm text-muted-foreground mt-1">{summary}</p>
        {note && <p className="text-xs text-muted-foreground mt-2">{note}</p>}

        {}
        {webauthnScope && (
          <div className="mt-4">
            <WebauthnStepUpChrome scope={webauthnScope} enabled={open} onAuthorized={onWebauthnAuthorized ?? (() => {})} />
          </div>
        )}

        <div className="flex justify-center gap-4 my-6">
          {[0, 1, 2, 3].map((i) => (
            <div
              key={i}
              className={`w-3.5 h-3.5 rounded-full border-2 transition-all duration-150 ${
                i < digits.length ? "bg-primary border-primary scale-110" : "border-border bg-transparent"
              }`}
            />
          ))}
        </div>

        {error && (
          <p className="text-xs text-destructive font-medium mb-3 text-center px-2" data-testid="pin-confirm-error">
            {error}
          </p>
        )}

        {}
        {typeof attemptsLeft === "number" && attemptsLeft > 0 && (
          <p className="text-xs text-muted-foreground mb-3 text-center">
            {attemptsLeft} attempt{attemptsLeft === 1 ? "" : "s"} remaining before money-out is paused for
            24 hours.
          </p>
        )}

        {confirming ? (
          <div className="flex justify-center py-10">
            <Loader2 className="w-6 h-6 animate-spin text-primary" />
          </div>
        ) : (
          <div className="grid grid-cols-3 gap-3">
            {pad.map((key, i) => {
              if (key === "") return <div key={i} />;
              if (key === "⌫")
                return (
                  <button
                    key={i}
                    onClick={() => setDigits((d) => d.slice(0, -1))}
                    className="h-14 rounded-2xl flex items-center justify-center text-muted-foreground hover:bg-muted active:scale-95 transition-all"
                    data-testid="pin-confirm-backspace"
                    aria-label="Delete last digit"
                  >
                    <svg width="20" height="16" viewBox="0 0 20 16" fill="none">
                      <path d="M7 1L1 8l6 7h12V1H7z" stroke="currentColor" strokeWidth="1.5" fill="none" />
                      <path d="M12 5l4 6M16 5l-4 6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                    </svg>
                  </button>
                );
              return (
                <button
                  key={i}
                  onClick={() => press(key)}
                  className="h-14 rounded-2xl bg-background border border-border/60 text-xl font-semibold text-foreground hover:bg-muted active:scale-95 transition-all shadow-sm"
                  data-testid={`pin-confirm-key-${key}`}
                >
                  {key}
                </button>
              );
            })}
          </div>
        )}

        <p className="text-xs text-muted-foreground text-center mt-5">
          PulsePay will never ask for your PIN by call, SMS or email.
        </p>
      </div>
    </div>
  );
}
