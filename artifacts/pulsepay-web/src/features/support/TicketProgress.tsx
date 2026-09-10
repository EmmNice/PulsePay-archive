import { Check } from "lucide-react";

import type { CustomerTicketStep } from "./types";

/**
 * The three-step case tracker.
 *
 * A customer's first question is never "which internal queue is this in", it is
 * "is anyone doing anything". A tracker answers that at a glance, which is why
 * banks put one on every case page and why this shows the customer-facing steps
 * rather than the internal status set.
 *
 * The interim states — "waiting for you", "checking with provider" and
 * "escalated" — are handled as states of the "under review" step rather than
 * extra dots: they are all "someone is dealing with it", just waiting on a
 * different party, and adding a dot for each would imply progress that has not
 * happened. The review dot's label names whichever party we're waiting on. A
 * declined case shows its final dot as "Declined".
 */

const STEP_LABELS: Record<CustomerTicketStep, string> = {
  submitted: "Submitted",
  under_review: "Under Review",
  waiting_for_you: "Waiting for You",
  checking_provider: "Checking With Provider",
  escalated: "Escalated",
  resolved: "Resolved",
  declined: "Declined",
};

/** Interim states that all render on the "under review" dot. */
const IN_REVIEW: ReadonlySet<CustomerTicketStep> = new Set<CustomerTicketStep>([
  "under_review",
  "waiting_for_you",
  "checking_provider",
  "escalated",
]);

export function TicketProgress({
  current,
  journey,
}: {
  current: CustomerTicketStep;
  journey: CustomerTicketStep[];
}) {
  // The interim states are displayed on the under-review dot, so they map onto
  // that step for the purpose of working out how far the case has come.
  const inReview = IN_REVIEW.has(current);
  const isDeclined = current === "declined";
  const effective: CustomerTicketStep = inReview ? "under_review" : current;
  /*
   * A finished case (resolved OR declined) reads with every step complete. Showing
   * the last dot as "active" implied work still in progress on a case nobody is
   * working.
   */
  const isFinished = current === "resolved" || isDeclined;
  const currentIndex = isFinished ? journey.length : journey.indexOf(effective);

  return (
    <ol className="flex items-start" data-testid="ticket-progress">
      {journey.map((step, index) => {
        const done = index < currentIndex;
        const active = index === currentIndex;
        const isLast = index === journey.length - 1;
        // Name the party we're waiting on when the review dot is active; show the
        // final dot as "Declined" for a declined case.
        let label = STEP_LABELS[step];
        if (active && inReview && current !== "under_review") label = STEP_LABELS[current];
        if (step === "resolved" && isDeclined) label = STEP_LABELS.declined;

        return (
          <li key={step} className="flex flex-1 items-start last:flex-none">
            <div className="flex flex-col items-center gap-1.5">
              <span
                className={[
                  "flex h-6 w-6 shrink-0 items-center justify-center rounded-full border-2 transition-colors",
                  done
                    ? "border-success bg-success text-success-foreground"
                    : active
                      ? current === "waiting_for_you"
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
