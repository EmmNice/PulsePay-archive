/**
 * The buttons Fin's prompt has been claiming exist.
 *
 * ## Why this file had to be written
 *
 * The server has proposed confirmable actions since the Fin planning layer landed.
 * `POST /api/ai/money-chat` returns an `actions` array, and `buildActionInstruction` puts this
 * in the system prompt:
 *
 *   > Alongside your reply, the app is showing the customer a button for each of these
 *   > ...
 *   > NEVER say you have done it. Nothing has been created, changed or saved. It happens only
 *   > when the customer taps the button.
 *
 * Neither client rendered them. So Fin was instructed to reference buttons that did not exist,
 * and correctly told the customer nothing had been saved — leaving them with a description of a
 * budget and no way to accept it. The model was being honest about a UI that was missing.
 *
 * ## Why the summary is shown and not just the label
 *
 * Because checking the number is the entire point. `parseAmount` in the server's
 * `fin/actions.ts` says it: the customer should see `₦500,000.00` in the confirmation, never
 * "500k", "because the point of the confirmation is to check the number". A button reading
 * "Set up this goal" with the figure hidden is a button that gets tapped without being read.
 *
 * ## Why each action can only be confirmed once
 *
 * This is correctness, not tidiness. `PUT /api/fin/budgets/:category` is an upsert and would
 * survive a double tap, but `POST /api/fin/goals` is not — it would create a second identical
 * goal. So a confirmed action is disabled permanently, and only a *failed* one can be retried,
 * because a failure means nothing was written.
 */

import { Check, Loader2 } from "lucide-react";

import { cn } from "@/lib/utils";

/**
 * A proposal from the server, verbatim.
 *
 * Every field is the server's. The client does not compose the endpoint, choose the method or
 * build the body — it posts back exactly what it was given. That is what keeps the figure the
 * customer confirmed identical to the figure that gets stored, and it is why the model cannot
 * influence any of it: these are parsed deterministically from the customer's own message,
 * never from the model's output.
 */
export interface FinAction {
  /** `create_goal` | `create_budget` | `remember_income`. */
  kind: string;
  /** The button text, phrased as the thing it will do. */
  label: string;
  /** One line describing the outcome in full, including the exact amount. */
  summary: string;
  endpoint: string;
  method: "PUT" | "POST";
  body: Record<string, unknown>;
  /**
   * Where this proposal has got to.
   *
   * Absent means never attempted. `done` is terminal — see the note above on why a confirmed
   * action must not be re-confirmable.
   */
  status?: "running" | "done" | "failed";
  /** Why it failed, in the server's words where it gave any. */
  error?: string;
}

export function FinActions({
  actions,
  onConfirm,
}: {
  actions: readonly FinAction[];
  onConfirm: (index: number) => void;
}) {
  if (!actions.length) return null;

  return (
    <div className="mt-2 space-y-2" data-testid="fin-actions">
      {actions.map((action, index) => {
        const done = action.status === "done";
        const running = action.status === "running";
        const failed = action.status === "failed";

        return (
          <div
            key={`${action.kind}-${action.endpoint}-${index}`}
            data-testid="fin-action"
            data-fin-action-kind={action.kind}
            data-fin-action-status={action.status ?? "idle"}
            className={cn(
              "rounded-2xl border bg-card px-3.5 py-3",
              done ? "border-success/30 bg-success-surface/40" : "border-border/60",
            )}
          >
            {/*
              The summary first, above the button. The customer reads what will happen and
              then decides — a layout that puts the control first invites the reverse.
            */}
            <p className="text-sm leading-relaxed text-foreground">{action.summary}</p>

            {failed && action.error && (
              <p className="mt-1.5 text-xs text-destructive" data-testid="text-fin-action-error">
                {action.error}
              </p>
            )}

            <button
              type="button"
              onClick={() => onConfirm(index)}
              /*
               * Disabled while running and permanently once done. A `done` button that still
               * responds is how a customer ends up with two identical savings goals.
               */
              disabled={done || running}
              data-testid="button-fin-action"
              className={cn(
                "mt-2.5 inline-flex min-h-tap items-center justify-center gap-2 rounded-xl px-4 py-2 text-sm font-semibold transition-all",
                done
                  ? "cursor-default bg-success-surface text-success"
                  : "bg-primary text-primary-foreground hover:opacity-90 active:scale-[0.98] disabled:opacity-60",
              )}
            >
              {running && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
              {done && <Check className="h-3.5 w-3.5" aria-hidden="true" />}
              {/*
                The label changes to the past tense on success, because "Set this budget" next
                to a tick reads as an instruction that is still outstanding. `Try again` on
                failure is safe to offer precisely because a failure wrote nothing.
              */}
              {done ? "Done" : running ? "Saving…" : failed ? "Try again" : action.label}
            </button>
          </div>
        );
      })}
    </div>
  );
}

/**
 * The cache key a confirmed action invalidates.
 *
 * Derived from the endpoint the server chose rather than from `kind`, so a new action kind
 * pointing at an existing collection refreshes it without another change here. Returns null
 * when nothing needs refreshing, which is the safe default — a stale list is a smaller problem
 * than guessing at a key that does not exist.
 */
export function queryKeyForAction(endpoint: string): string | null {
  if (endpoint.startsWith("/api/fin/goals")) return "/api/fin/goals";
  if (endpoint.startsWith("/api/fin/budgets")) return "/api/fin/budgets";
  if (endpoint.startsWith("/api/fin/memory")) return "/api/fin/memory";
  return null;
}
