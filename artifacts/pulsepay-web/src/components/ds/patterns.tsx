import * as React from "react";
import { AlertCircle, RefreshCw } from "lucide-react";

import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";

export interface SectionHeaderProps extends React.HTMLAttributes<HTMLDivElement> {
  title: string;
  description?: string;
  action?: React.ReactNode;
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

export interface DataRowProps extends React.HTMLAttributes<HTMLDivElement> {
  label: string;
  value: React.ReactNode;
  hint?: string;
  emphasis?: boolean;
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

export interface EmptyStateProps extends React.HTMLAttributes<HTMLDivElement> {
  icon?: React.ComponentType<{ className?: string }>;
  title: string;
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

export interface ErrorStateProps extends React.HTMLAttributes<HTMLDivElement> {
  title?: string;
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
