import { Check } from "lucide-react";

/**
 * The onboarding progress rail.
 *
 * Replaces two hardcoded `<div className="w-8 h-1 bg-primary" />` pairs that were
 * duplicated across the form and OTP screens and driven by nothing — they showed
 * "1 of 2" regardless of where the customer actually was.
 *
 * Labels are short on purpose. At 320px five words plus five numbers is already
 * most of the width, so the step name is only rendered for the current step and
 * the rest are numbers or ticks.
 */
/**
 * Three stages, each of which takes input. That is the whole flow.
 *
 * It listed five, then four. Every screen that never asked the customer for
 * anything has now gone: "Personal" and "Address" were merged into one "About
 * you" step, and the input-free "Ready" screen was removed entirely. Email and
 * phone are proven together on the single "Verify" step. A rail must never
 * promise more steps than the flow actually has — counting a screen the customer
 * does not fill in makes signup look longer than it is.
 *
 * `COMPLETE` is intentionally NOT a rail step: reaching it means onboarding is
 * over and the customer is on the dashboard, so it would be a dot that can never
 * be "current". `RailStep` still accepts it as an input for safety, and it maps
 * to "all done" (every dot ticked).
 */
export const ONBOARDING_RAIL = [
  { key: "ACCOUNT", label: "Account" },
  { key: "VERIFY", label: "Verify" },
  { key: "PROFILE", label: "About you" },
] as const;

export type RailStep = (typeof ONBOARDING_RAIL)[number]["key"] | "COMPLETE";

export function StepRail({ current }: { current: RailStep }) {
  // COMPLETE is off the end of the rail, so every dot reads as done.
  const currentIndex = current === "COMPLETE"
    ? ONBOARDING_RAIL.length
    : ONBOARDING_RAIL.findIndex((s) => s.key === current);

  return (
    <nav aria-label="Onboarding progress" className="w-full">
      <ol className="flex items-center gap-1.5" data-testid="onboarding-rail">
        {ONBOARDING_RAIL.map((step, i) => {
          const done = i < currentIndex;
          const active = i === currentIndex;
          return (
            <li
              key={step.key}
              className="flex items-center gap-1.5 min-w-0"
              aria-current={active ? "step" : undefined}
              data-testid={`rail-${step.key.toLowerCase()}`}
            >
              <span
                className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-micro font-bold transition-colors ${
                  done
                    ? "bg-primary-fill text-primary-foreground"
                    : active
                      ? "bg-primary-fill text-primary-foreground"
                      : "bg-muted text-muted-foreground"
                }`}
              >
                {done ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : i + 1}
              </span>
              {/* Only the active label is rendered, so the rail fits at 320px. */}
              {active && (
                <span className="truncate text-caption font-semibold text-foreground">{step.label}</span>
              )}
              {i < ONBOARDING_RAIL.length - 1 && (
                <span
                  className={`h-px w-3 shrink-0 sm:w-5 ${done ? "bg-primary" : "bg-border"}`}
                  aria-hidden="true"
                />
              )}
            </li>
          );
        })}
      </ol>
      <p className="sr-only">
        {currentIndex >= ONBOARDING_RAIL.length
          ? "Onboarding complete"
          : `Step ${currentIndex + 1} of ${ONBOARDING_RAIL.length}: ${ONBOARDING_RAIL[currentIndex]?.label}`}
      </p>
    </nav>
  );
}
