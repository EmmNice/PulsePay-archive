import { Check, ChevronRight, Loader2 } from "lucide-react";
import { Link } from "wouter";

import { cn } from "@/lib/utils";
import {
  isRenderableFinDestination,
  resolveFinDestination,
  type FinDestination,
} from "./finDestinations";

export type { FinDestination } from "./finDestinations";

export interface FinAction {
  kind: string;
  label: string;
  summary: string;
  endpoint: string;
  method: "PUT" | "POST";
  body: Record<string, unknown>;
  status?: "running" | "done" | "failed";
  error?: string;
  /**
   * A screen offered by the confirmation once the action has run, such as the new Vault's screen,
   * where Auto Fund needs the transaction PIN. Set from the confirm response, never on the proposal.
   */
  destination?: FinDestination;
}

/**
 * A link that opens a screen. It sends no request, and is outlined with a chevron so it cannot be
 * mistaken for a confirm button that moves money.
 */
export function FinDestinationLink({ destination }: { destination: FinDestination }) {
  const href = resolveFinDestination(destination);
  if (!href) return null;

  return (
    <Link
      href={href}
      data-testid="link-fin-destination"
      data-fin-destination={destination.destination}
      className="mt-2.5 inline-flex min-h-tap items-center justify-center gap-1.5 rounded-xl border-[1.5px] border-primary px-4 py-2 text-sm font-semibold text-primary transition-all hover:bg-primary/10 active:scale-[0.98]"
    >
      {destination.label}
      <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
    </Link>
  );
}

/**
 * Screens offered alongside the reply, for a request Fin cannot carry out. Kept apart from the
 * action cards, which do something when confirmed.
 */
export function FinDestinations({
  destinations,
}: {
  destinations: readonly FinDestination[];
}) {
  const renderable = destinations.filter(isRenderableFinDestination);
  if (!renderable.length) return null;

  return (
    <div className="mt-2 space-y-2" data-testid="fin-destinations">
      {renderable.map((destination, index) => (
        <div
          key={`${destination.destination}-${destination.vaultId ?? "none"}-${index}`}
          data-testid="fin-destination"
          className="rounded-2xl border border-border/60 bg-card px-3.5 py-3"
        >
          <p className="text-sm leading-relaxed text-foreground">{destination.summary}</p>
          <FinDestinationLink destination={destination} />
        </div>
      ))}
    </div>
  );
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

            {/* Shown only once the action has run; before that there is no Vault to open. */}
            {done && action.destination && (
              <FinDestinationLink destination={action.destination} />
            )}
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
