import type { ReactNode } from "react";
import { AlertTriangle, Check, Inbox, Loader2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { toUserMessage } from "@/lib/errors";

export interface EmailListStateProps {
  isLoading: boolean;
  error: unknown;
  isEmpty: boolean;
  noun: string;
  emptyHint?: string;
  skeletonRows?: number;
  onRetry?: () => void;
  children?: ReactNode;
}

export function EmailListState({
  isLoading,
  error,
  isEmpty,
  noun,
  emptyHint,
  skeletonRows = 4,
  onRetry,
  children = null,
}: EmailListStateProps) {
  if (error) {
    return (
      <div
        className="rounded-xl border border-destructive/40 bg-destructive/5 p-6 text-center"
        role="alert"
        data-testid="email-list-error"
      >
        <AlertTriangle className="mx-auto mb-3 h-6 w-6 text-destructive" aria-hidden />
        <p className="text-sm font-medium text-admin-content-foreground">
          Could not load {noun}.
        </p>
        {}
        <p className="mt-1 text-xs text-admin-muted-foreground">{toUserMessage(error)}</p>
        {onRetry && (
          <Button variant="outline" size="sm" className="mt-4" onClick={onRetry}>
            <RefreshCw className="mr-2 h-3.5 w-3.5" aria-hidden />
            Try again
          </Button>
        )}
      </div>
    );
  }

  if (isLoading) {
    return (
      <div className="space-y-2" aria-busy="true" aria-live="polite" data-testid="email-list-loading">
        {}
        <span className="sr-only">Loading {noun}…</span>
        {Array.from({ length: skeletonRows }).map((_, i) => (
          <Skeleton key={i} className="h-14 w-full rounded-lg" />
        ))}
      </div>
    );
  }

  if (isEmpty) {
    return (
      <div
        className="rounded-xl border border-dashed border-border/60 p-8 text-center"
        data-testid="email-list-empty"
      >
        <Inbox className="mx-auto mb-3 h-6 w-6 text-admin-muted-foreground" aria-hidden />
        <p className="text-sm font-medium text-admin-content-foreground">No {noun} yet.</p>
        {emptyHint && (
          <p className="mx-auto mt-1 max-w-md text-xs text-admin-muted-foreground">{emptyHint}</p>
        )}
      </div>
    );
  }

  return <>{children}</>;
}

export function StepCard({
  step,
  title,
  hint,
  complete = false,
  children,
}: {
  step: number;
  title: string;
  hint?: string;
  complete?: boolean;
  children: ReactNode;
}) {
  return (
    <section
      className="rounded-2xl border border-border/60 bg-card p-4 shadow-e1 sm:p-5"
      data-testid={`email-step-${step}`}
    >
      <header className="mb-3 flex items-start gap-3">
        <span
          className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-micro font-semibold ${
            complete
              ? "bg-success/15 text-success"
              : "bg-admin-muted text-admin-muted-foreground"
          }`}
          aria-hidden
        >
          {complete ? <Check className="h-3.5 w-3.5" /> : step}
        </span>
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-admin-content-foreground">
            {step} · {title}
          </h3>
          {hint && <p className="mt-0.5 text-xs text-admin-muted-foreground">{hint}</p>}
        </div>
      </header>
      <div className="space-y-3">{children}</div>
    </section>
  );
}

export function InlineSpinner({ label }: { label: string }) {
  return (
    <>
      <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" aria-hidden />
      <span>{label}</span>
    </>
  );
}

export function StatBlock({
  label,
  value,
  hint,
  tone = "neutral",
}: {
  label: string;
  value: string | number;
  hint?: string;
  tone?: "neutral" | "good" | "warn" | "bad";
}) {
  const toneClass =
    tone === "good"
      ? "text-success"
      : tone === "warn"
        ? "text-warning"
        : tone === "bad"
          ? "text-destructive"
          : "text-admin-content-foreground";

  return (
    <div className="rounded-xl border border-border/60 bg-admin-muted/40 p-4">
      <p className="text-overline text-admin-muted-foreground">{label}</p>
      <p className={`mt-1 text-2xl font-semibold tabular-nums ${toneClass}`}>{value}</p>
      {hint && <p className="mt-1 text-xs text-admin-muted-foreground">{hint}</p>}
    </div>
  );
}
