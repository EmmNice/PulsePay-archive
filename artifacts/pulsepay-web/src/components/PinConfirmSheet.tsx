import { useEffect, useState } from "react";
import { Loader2, ShieldCheck, X } from "lucide-react";
import { WebauthnStepUpChrome } from "@/components/WebauthnStepUpChrome";
import type { WebauthnScope } from "@/lib/webauthn";

/**
 * A transaction-PIN prompt that COLLECTS the PIN and hands it back.
 *
 * ## Why it hands the PIN back instead of verifying it
 *
 * The card section previously verified a PIN through `POST /api/pin/verify` and
 * then performed the operation WITHOUT sending the PIN. Two separate things
 * happened: a client-side check that proved nothing to the server, and a
 * server-side gate (`requirePinForDebit`) that was never satisfied. The result was
 * that funding a card failed with `PIN_REQUIRED` for every customer who had a PIN
 * — they typed the correct PIN and were told something had gone wrong.
 *
 * So this component does not authenticate anything. It gathers four digits and
 * gives them to the caller, which sends them WITH the operation, so the server
 * verifies the PIN exactly once as part of the action it authorises. That also
 * means one attempt is spent per real attempt, rather than two round trips
 * disagreeing about whether anything happened.
 *
 * ## Why it states a reason
 *
 * A PIN prompt with no stated purpose trains people to enter their PIN whenever
 * something asks for it, which is the habit that makes phishing work. `summary` is
 * the specific action in the customer's own terms — "Fund your card with ₦5,000
 * ($2.99)" — so what is being authorised is on screen at the moment of
 * authorising it.
 *
 * ## Why it is only mounted when needed
 *
 * The caller must validate everything else first. The card section used to gate
 * the WHOLE area behind a PIN before anything was on screen, which meant a
 * customer who only wanted to check a balance was asked to authorise nothing in
 * particular — and, because the gate lived in shipped JavaScript, anyone who
 * wanted the card credentials could call the API directly and skip it. The gate
 * now lives on the server, on the two endpoints that warrant it, and this prompt
 * appears at the moment those are invoked.
 */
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
  /** What the PIN authorises, stated concretely. */
  summary: string;
  /** Optional extra reassurance, e.g. where the money is going. */
  note?: string;
  /** True while the caller's request is in flight. */
  confirming?: boolean;
  error?: string | null;
  attemptsLeft?: number | null;
  onConfirm: (pin: string) => void;
  onCancel: () => void;
  /**
   * Which action this authorises, for passkey step-up. Mirrors `PinVerifyModal`
   * — see its docblock. Omitted means keypad-only, exactly as before.
   */
  webauthnScope?: WebauthnScope;
  /** Called with the grant nonce on a successful passkey step-up, INSTEAD of `onConfirm`. */
  onWebauthnAuthorized?: (nonce: string) => void;
}) {
  const [digits, setDigits] = useState<string[]>([]);

  /*
   * Clear the entry whenever the sheet opens, and whenever the caller reports an
   * error. Leaving stale digits after a rejection means the next tap appends to a
   * PIN that was already wrong, so the customer submits five digits' worth of
   * nonsense and burns another attempt without understanding why.
   */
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

        {/* What this PIN will do, before the keypad. */}
        <h2 className="text-base font-bold text-foreground">{title}</h2>
        <p className="text-sm text-muted-foreground mt-1">{summary}</p>
        {note && <p className="text-xs text-muted-foreground mt-2">{note}</p>}

        {/*
          Passkey step-up. `enabled: open` — this component is declared once
          by its caller and rendered unconditionally with only `open`
          toggling, so gating the automatic attempt on it is what stops the
          OS-level prompt firing the instant the PARENT PAGE mounts rather
          than when this sheet actually opens.
        */}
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

        {/*
          The attempt budget, ONLY when the server has reported it. Never guessed:
          an invented count either alarms a customer with attempts to spare or
          reassures one who has none left.
        */}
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
