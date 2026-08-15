import { Check } from "lucide-react";

import type { CustomerTicketStep } from "./types";

/**
 * The four-step case tracker.
 *
 * A customer's first question is never "which internal queue is this in", it is
 * "is anyone doing anything". A tracker answers that at a glance, which is why
 * banks put one on every case page and why this shows the customer-facing steps
 * rather than the internal status set.
 *
 * ACTION_REQUIRED is handled as a state of the "under review" step rather than a
 * fifth dot: it is still the same stage of the case, it just happens to be
 * waiting on the customer, and adding a step would imply progress that has not
 * happened.
 */

const STEP_LABELS: Record<CustomerTicketStep, string> = {
  submitted: "Submitted",
  received: "Received",
  under_review: "Under review",
  action_required: "Action required",
  resolved: "Resolved",
  closed: "Closed",
};

export function TicketProgress({
  current,
  journey,
}: {
  current: CustomerTicketStep;
  journey: CustomerTicketStep[];
}) {
  // "Action required" is displayed on the under-review dot, so it maps onto that
  // step for the purpose of working out how far the case has come.
  const effective: CustomerTicketStep = current === "action_required" ? "under_review" : current;
  /*
   * A closed case is finished, so every step reads as complete. Showing the last
   * dot as "active" implied work still in progress on a case nobody is working.
   */
  const isFinished = current === "closed";
  const currentIndex = isFinished ? journey.length : journey.indexOf(effective);

  return (
    <ol className="flex items-start" data-testid="ticket-progress">
      {journey.map((step, index) => {
        const done = index < currentIndex;
        const active = index === currentIndex;
        const isLast = index === journey.length - 1;
        const label =
          active && current === "action_required" ? STEP_LABELS.action_required : STEP_LABELS[step];

        return (
          <li key={step} className="flex flex-1 items-start last:flex-none">
            <div className="flex flex-col items-center gap-1.5">
              <span
                className={[
                  "flex h-6 w-6 shrink-0 items-center justify-center rounded-full border-2 transition-colors",
                  done
                    ? "border-success bg-success text-success-foreground"
                    : active
                      ? current === "action_required"
                        ? "border-warning bg-warning-surface text-warning"
                        : "border-primary bg-primary-fill text-primary-foreground"
                      : "border-border bg-card text-muted-foreground",
                ].join(" ")}
                aria-hidden="true"
              >
                {done ? (
                  <Check className="h-3.5 w-3.5" strokeWidth={3} />
                ) : (
                  <span
                    className={active ? "h-2 w-2 rounded-full bg-current" : "h-1.5 w-1.5 rounded-full bg-current"}
                  />
                )}
              </span>
              <span
                className={[
                  "max-w-[5.5rem] text-center text-micro leading-tight",
                  active ? "font-semibold text-foreground" : "text-muted-foreground",
                ].join(" ")}
              >
                {label}
              </span>
            </div>
            {!isLast && (
              <span
                className={[
                  "mt-3 h-0.5 flex-1 rounded-full",
                  index < currentIndex ? "bg-success" : "bg-border",
                ].join(" ")}
                aria-hidden="true"
              />
            )}
          </li>
        );
      })}
    </ol>
  );
}

/** Screen-reader friendly sentence, since the tracker itself is visual. */
export function ticketProgressSummary(current: CustomerTicketStep): string {
  return `Case status: ${STEP_LABELS[current]}`;
}
