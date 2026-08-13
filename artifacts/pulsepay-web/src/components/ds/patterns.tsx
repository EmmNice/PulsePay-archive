import * as React from "react";
import { AlertCircle, RefreshCw } from "lucide-react";

import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";

/**
 * Shared layout and state patterns.
 *
 * The audit found only 9 of 33 screens had any empty state and 13 of 33 had a
 * loading state, each hand-rolled differently. These components give every
 * screen the same vocabulary so the gaps can be closed consistently.
 */

/* -------------------------------------------------------------------------- */
/* SectionHeader                                                              */
/* -------------------------------------------------------------------------- */

export interface SectionHeaderProps extends React.HTMLAttributes<HTMLDivElement> {
  title: string;
  description?: string;
  /** Right-aligned affordance, typically a "See all" link or a filter. */
  action?: React.ReactNode;
  /** Renders the title as the given heading level for correct document outline. */
  as?: "h1" | "h2" | "h3";
}

export function SectionHeader({
  title,
  description,
  action,
  as: Heading = "h2",
  className,
  ...props
}: SectionHeaderProps) {
  return (
    <div className={cn("flex items-start justify-between gap-4", className)} {...props}>
      <div className="min-w-0">
        <Heading className={Heading === "h1" ? "text-title" : "text-heading"}>{title}</Heading>
        {description && (
          <p className="text-label mt-1 text-muted-foreground">{description}</p>
        )}
      </div>
      {action && <div className="shrink-0">{action}</div>}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* DataRow — the label/value row used by receipts, reviews and detail screens  */
/* -------------------------------------------------------------------------- */

export interface DataRowProps extends React.HTMLAttributes<HTMLDivElement> {
  label: string;
  /** Rendered on the right. Pass a <Money> or <StatusBadge> where relevant. */
  value: React.ReactNode;
  /** Secondary line under the value, e.g. a bank name under an account number. */
  hint?: string;
  /** Emphasise as the decisive figure of the screen (the total). */
  emphasis?: boolean;
  /** Allow long references to wrap instead of overflowing. */
  wrap?: boolean;
}

export function DataRow({
  label,
  value,
  hint,
  emphasis = false,
  wrap = false,
  className,
  ...props
}: DataRowProps) {
  return (
    <div
      className={cn(
        "flex items-start justify-between gap-4 py-2.5",
        emphasis && "border-t border-border pt-3 mt-1",
        className,
      )}
      {...props}
    >
      <span
        className={cn(
          "shrink-0 text-label",
          emphasis ? "text-foreground font-semibold" : "text-muted-foreground",
        )}
      >
        {label}
      </span>
      <span className={cn("min-w-0 text-right", wrap ? "break-all" : "truncate")}>
        <span className={cn("block", emphasis ? "text-subheading" : "text-body-strong")}>
          {value}
        </span>
        {hint && <span className="text-caption mt-0.5 block text-muted-foreground">{hint}</span>}
      </span>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* EmptyState                                                                 */
/* -------------------------------------------------------------------------- */

export interface EmptyStateProps extends React.HTMLAttributes<HTMLDivElement> {
  icon?: React.ComponentType<{ className?: string }>;
  title: string;
  /** One sentence explaining what will appear here and how to make it appear. */
  description?: string;
  action?: React.ReactNode;
  size?: "sm" | "md";
}

export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
  size = "md",
  className,
  ...props
}: EmptyStateProps) {
  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center text-center",
        size === "sm" ? "gap-2 px-4 py-8" : "gap-3 px-6 py-14",
        className,
      )}
      {...props}
    >
      {Icon && (
        <div
          className={cn(
            "flex items-center justify-center rounded-full bg-muted text-muted-foreground",
            size === "sm" ? "h-10 w-10" : "h-14 w-14",
          )}
          aria-hidden="true"
        >
          <Icon className={size === "sm" ? "h-5 w-5" : "h-6 w-6"} />
        </div>
      )}
      <p className={size === "sm" ? "text-body-strong" : "text-subheading"}>{title}</p>
      {description && (
        <p className="text-label max-w-xs text-muted-foreground">{description}</p>
      )}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* ErrorState                                                                 */
/* -------------------------------------------------------------------------- */

export interface ErrorStateProps extends React.HTMLAttributes<HTMLDivElement> {
  title?: string;
  /**
   * What went wrong, in the customer's terms. Never pass a raw exception
   * message or a provider error code here — those belong in the logs.
   */
  description?: string;
  onRetry?: () => void;
  retryLabel?: string;
  size?: "sm" | "md";
}

export function ErrorState({
  title = "We could not load this",
  description = "Check your connection and try again. Your money is safe.",
  onRetry,
  retryLabel = "Try again",
  size = "md",
  className,
  ...props
}: ErrorStateProps) {
  return (
    <div
      role="alert"
      className={cn(
        "flex flex-col items-center justify-center text-center",
        size === "sm" ? "gap-2 px-4 py-8" : "gap-3 px-6 py-14",
        className,
      )}
      {...props}
    >
      <div
        className={cn(
          "flex items-center justify-center rounded-full bg-destructive-surface text-destructive",
          size === "sm" ? "h-10 w-10" : "h-14 w-14",
        )}
        aria-hidden="true"
      >
        <AlertCircle className={size === "sm" ? "h-5 w-5" : "h-6 w-6"} />
      </div>
      <p className={size === "sm" ? "text-body-strong" : "text-subheading"}>{title}</p>
      <p className="text-label max-w-xs text-muted-foreground">{description}</p>
      {onRetry && (
        <Button variant="outline" size="sm" onClick={onRetry} className="mt-2">
          <RefreshCw className="h-4 w-4" />
          {retryLabel}
        </Button>
      )}
    </div>
  );
}
