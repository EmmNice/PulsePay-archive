/**
 * The three states every list in the Email module must be able to show.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Why this is a shared component and not three ternaries per screen
 *
 * An empty screen with no explanation is a bug, not a neutral outcome. There are three completely
 * different reasons a list can render nothing, and an operator has to be able to tell them apart:
 *
 *   loading  the answer is coming
 *   empty    the answer is "nothing", and that is a fact about the data
 *   error    there is no answer, and something is wrong
 *
 * Collapsing them produces the failure this module has to avoid: a fetch fails, the array stays empty,
 * and the screen reads "No campaigns yet" — so an operator concludes nothing has ever been sent when in
 * fact the request 403'd because they lack the permission. They then compose a campaign that is already
 * out there.
 *
 * Written once because a per-screen implementation is how one of the five ends up handling only two of
 * the three. `EmailListState` renders nothing when there is data, so the caller wraps rather than
 * branches.
 *
 * ## Colours
 *
 * Semantic tokens only — `admin-muted-foreground`, `destructive`, `border-border`. No hex, no
 * `text-red-500`. The admin console has two theme scopes and a hard-coded colour is legible in one of
 * them at best; `admin-theme-legibility.test.ts` exists because that has already happened here.
 */
import type { ReactNode } from "react";
import { AlertTriangle, Check, Inbox, Loader2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { toUserMessage } from "@/lib/errors";

export interface EmailListStateProps {
  isLoading: boolean;
  error: unknown;
  /** True when the request succeeded and returned nothing. */
  isEmpty: boolean;
  /** What the list would have contained, for the empty message. e.g. "campaigns". */
  noun: string;
  /**
   * Why it is empty, when "nothing here" needs explaining.
   *
   * Optional but strongly encouraged: "No campaigns yet" is a fact, while "No campaigns yet — compose
   * one to reach your customers" tells an operator whether they are looking at a working screen.
   */
  emptyHint?: string;
  /** How many skeleton rows to show while loading. Match the real row height. */
  skeletonRows?: number;
  onRetry?: () => void;
  children?: ReactNode;
}

/**
 * Renders the loading, empty or error state — or `children` (default: nothing) when there is data.
 *
 * The precedence is error → loading → empty. Error first, deliberately: a refetch that fails while
 * stale data is present would otherwise show a spinner forever and never mention the failure.
 */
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
        {/*
         * The actual reason, not a generic apology. `toUserMessage` already strips anything unsafe, and
         * an operator who can see "403" knows to check their role instead of retrying forever.
         */}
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
        {/*
         * Skeletons rather than a bare spinner: they occupy the height the rows will occupy, so the
         * screen does not jump when the data lands. The visually-hidden text is what a screen reader
         * gets, because a skeleton communicates nothing to one.
         */}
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

/**
 * One numbered step in a sequence.
 *
 * ## Why the composer is numbered at all
 *
 * The previous version was one long form. That works when you already know the order, and it is
 * exactly wrong for a screen used rarely and under pressure — an operator sending an announcement
 * needs to know what remains, and a flat form gives no answer. Numbering makes the sequence the
 * subject of the layout: pick an audience, write it, check it, send it.
 *
 * `complete` drives a tick rather than hiding anything. Collapsing finished steps would stop an
 * operator re-reading the category they chose, which is the one decision worth re-reading before a
 * send that cannot be recalled.
 */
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
          className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold ${
            complete
              ? "bg-emerald-500/15 text-emerald-500"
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

/** A small inline spinner for buttons, so a pending action is visible without a layout shift. */
export function InlineSpinner({ label }: { label: string }) {
  return (
    <>
      <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" aria-hidden />
      <span>{label}</span>
    </>
  );
}

/**
 * A labelled number, used across the Email screens.
 *
 * `tone` is a semantic name rather than a colour, so the caller never picks a hex. `warn` and `bad`
 * both exist because "some customers excluded" and "customers we cannot reach" need different weight,
 * and a single "highlight" tone would make an operator read them the same way.
 */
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
      ? "text-emerald-500"
      : tone === "warn"
        ? "text-amber-500"
        : tone === "bad"
          ? "text-destructive"
          : "text-admin-content-foreground";

  return (
    <div className="rounded-xl border border-border/60 bg-admin-muted/40 p-4">
      <p className="text-[11px] uppercase tracking-wide text-admin-muted-foreground">{label}</p>
      <p className={`mt-1 text-2xl font-semibold tabular-nums ${toneClass}`}>{value}</p>
      {hint && <p className="mt-1 text-xs text-admin-muted-foreground">{hint}</p>}
    </div>
  );
}
