/**
 * Toasts — transient confirmation that an action landed.
 *
 * WHY A LIVE REGION AND NOT JUST A FLOATING DIV. A toast that only appears visually is
 * invisible to a screen-reader user, so "API key revoked" simply never happens for them. The
 * container is an `aria-live` region: `polite` for a success (do not interrupt), `assertive`
 * for an error (interrupt, because it needs acting on).
 *
 * WHAT A TOAST MUST NOT BE USED FOR. Anything the user has to read to stay correct — an
 * error that needs a decision, or a secret shown once. Those belong in the page or a dialog,
 * because a toast disappears and cannot be recovered. The API-key secret is the canonical
 * example: it is rendered inline with a copy control, never toasted.
 */
import { type ReactNode, createContext, useCallback, useContext, useMemo, useState } from "react";
import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";
import { Button } from "./Button.js";
import { variantClass } from "../lib/cx.js";

export type ToastTone = "success" | "error" | "info";

export interface Toast {
  readonly id: number;
  readonly tone: ToastTone;
  readonly message: string;
}

interface ToastContextValue {
  readonly show: (tone: ToastTone, message: string) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

/** How long a toast stays. Errors linger, because they may need reading twice. */
const DISMISS_MS: Readonly<Record<ToastTone, number>> = {
  success: 4000,
  info: 5000,
  error: 8000,
};

export function ToastProvider({ children }: { readonly children: ReactNode }) {
  const [toasts, setToasts] = useState<readonly Toast[]>([]);

  const dismiss = useCallback((id: number) => {
    setToasts((current) => current.filter((toast) => toast.id !== id));
  }, []);

  const show = useCallback(
    (tone: ToastTone, message: string) => {
      // `Date.now()` plus a random tail: two toasts raised in the same millisecond must not
      // share a key, or React reuses one node and the second never appears.
      const id = Date.now() * 1000 + Math.floor(Math.random() * 1000);
      setToasts((current) => [...current, { id, tone, message }]);
      setTimeout(() => dismiss(id), DISMISS_MS[tone]);
    },
    [dismiss],
  );

  const value = useMemo(() => ({ show }), [show]);

  return (
    <ToastContext.Provider value={value}>
      {children}
      {/*
        Two regions, because politeness is per-region and cannot vary per message. An error
        must interrupt; a success must not.
      */}
      <div className="pp-toasts" aria-live="polite" aria-atomic="false">
        {toasts
          .filter((toast) => toast.tone !== "error")
          .map((toast) => (
            <ToastItem key={toast.id} toast={toast} onDismiss={dismiss} />
          ))}
      </div>
      <div className="pp-toasts pp-toasts--assertive" aria-live="assertive" aria-atomic="false">
        {toasts
          .filter((toast) => toast.tone === "error")
          .map((toast) => (
            <ToastItem key={toast.id} toast={toast} onDismiss={dismiss} />
          ))}
      </div>
    </ToastContext.Provider>
  );
}

function ToastItem({
  toast,
  onDismiss,
}: {
  readonly toast: Toast;
  readonly onDismiss: (id: number) => void;
}) {
  const Icon = toast.tone === "success" ? CheckCircle2 : toast.tone === "error" ? AlertCircle : Info;
  return (
    <div className={variantClass("pp-toast", { tone: toast.tone })}>
      <span className="pp-toast__icon" aria-hidden="true">
        <Icon size={16} />
      </span>
      <p className="pp-toast__message">{toast.message}</p>
      <Button
        iconOnly
        variant="ghost"
        size="sm"
        aria-label="Dismiss notification"
        onClick={() => onDismiss(toast.id)}
        leadingIcon={<X size={14} />}
      />
    </div>
  );
}

/**
 * Raise a toast.
 *
 * Throws when used outside a provider rather than silently doing nothing — a confirmation
 * that never appears is a user repeating an action they already completed.
 */
export function useToast(): ToastContextValue {
  const context = useContext(ToastContext);
  if (!context) {
    throw new Error("useToast must be used inside a <ToastProvider>.");
  }
  return context;
}
