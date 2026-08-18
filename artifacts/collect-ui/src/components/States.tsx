/**
 * The three states every data view must handle: loading, error, empty.
 *
 * THE DESIGN REQUIREMENT THIS ENCODES. An empty state is HONEST — a merchant with no
 * payments sees "No payments yet", never a zero-filled table or a placeholder chart. That
 * rule survived every backend phase and it is a design rule here, not a stopgap: an invented
 * number is worse than an absent one, because a merchant may act on it.
 *
 * `EmptyState` and `ErrorState` are deliberately different components with different visual
 * weight. "You have nothing yet" is a normal, calm state that often wants a call to action;
 * "we could not load this" is a problem that wants a retry. Collapsing them into one grey
 * paragraph — which is what the first version of this dashboard did — loses that distinction.
 */
import type { ReactNode } from "react";
import { AlertCircle, Inbox, RefreshCw, WifiOff } from "lucide-react";
import { Button } from "./Button.js";
import { variantClass } from "../lib/cx.js";

export interface EmptyStateProps {
  readonly title: string;
  readonly description?: ReactNode;
  readonly icon?: ReactNode;
  /** A primary action, when there is something useful to do. */
  readonly action?: ReactNode;
  readonly size?: "sm" | "md";
  readonly className?: string;
}

export function EmptyState({
  title,
  description,
  icon,
  action,
  size = "md",
  className,
}: EmptyStateProps) {
  return (
    <div className={variantClass("pp-empty", { size }, className)}>
      <span className="pp-empty__icon" aria-hidden="true">
        {icon ?? <Inbox size={size === "sm" ? 18 : 22} strokeWidth={1.75} />}
      </span>
      <p className="pp-empty__title">{title}</p>
      {description ? <p className="pp-empty__description">{description}</p> : null}
      {action ? <div className="pp-empty__action">{action}</div> : null}
    </div>
  );
}

export interface ErrorStateProps {
  /** The message from the API's error envelope. Shown as-is: it is written for a human. */
  readonly message: string;
  /** Distinguishes "could not reach the API" from "the API said no". */
  readonly kind?: "request" | "network";
  readonly onRetry?: () => void;
  readonly retryLabel?: string;
  readonly size?: "sm" | "md";
  readonly className?: string;
}

export function ErrorState({
  message,
  kind = "request",
  onRetry,
  retryLabel = "Try again",
  size = "md",
  className,
}: ErrorStateProps) {
  return (
    <div
      className={variantClass("pp-error-state", { size }, className)}
      // `alert` so the failure is announced immediately — a silently failed panel is a
      // merchant staring at nothing wondering whether their money is gone.
      role="alert"
    >
      <span className="pp-error-state__icon" aria-hidden="true">
        {kind === "network" ? <WifiOff size={20} strokeWidth={1.75} /> : <AlertCircle size={20} strokeWidth={1.75} />}
      </span>
      <div className="pp-error-state__content">
        <p className="pp-error-state__message">{message}</p>
        {kind === "network" ? (
          <p className="pp-error-state__hint">
            This looks like a connection problem rather than a problem with your account.
          </p>
        ) : null}
      </div>
      {onRetry ? (
        <Button variant="secondary" size="sm" onClick={onRetry} leadingIcon={<RefreshCw size={14} />}>
          {retryLabel}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * A short inline note for a state that is not an error but needs explaining.
 *
 * Its main use is the indeterminate case: "this payment is being verified with the provider"
 * — the UI's expression of the backend's refusal to call an unknown outcome a failure.
 */
export function Notice({
  tone = "info",
  children,
  icon,
}: {
  readonly tone?: "info" | "warning" | "pending" | "success";
  readonly children: ReactNode;
  readonly icon?: ReactNode;
}) {
  return (
    <div className={variantClass("pp-notice", { tone })}>
      {icon ? (
        <span className="pp-notice__icon" aria-hidden="true">
          {icon}
        </span>
      ) : null}
      <div className="pp-notice__content">{children}</div>
    </div>
  );
}
