import { Check, Loader2 } from "lucide-react";

import { cn } from "@/lib/utils";

export interface FinAction {
  kind: string;
  label: string;
  summary: string;
  endpoint: string;
  method: "PUT" | "POST";
  body: Record<string, unknown>;
  status?: "running" | "done" | "failed";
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
            {}
            <p className="text-sm leading-relaxed text-foreground">{action.summary}</p>

            {failed && action.error && (
              <p className="mt-1.5 text-xs text-destructive" data-testid="text-fin-action-error">
                {action.error}
              </p>
            )}

            <button
              type="button"
              onClick={() => onConfirm(index)}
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
              {}
              {done ? "Done" : running ? "Saving…" : failed ? "Try again" : action.label}
            </button>
          </div>
        );
      })}
    </div>
  );
}

export function queryKeyForAction(endpoint: string): string | null {
  if (endpoint.startsWith("/api/fin/goals")) return "/api/fin/goals";
  if (endpoint.startsWith("/api/fin/budgets")) return "/api/fin/budgets";
  if (endpoint.startsWith("/api/fin/memory")) return "/api/fin/memory";
  return null;
}
