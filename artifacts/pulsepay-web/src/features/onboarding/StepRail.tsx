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
 * Three stages that take input, then the dashboard.
 *
 * This listed five. Two of them were a problem: "Personal" and "Address" were
 * separate screens for five short fields between them, and "Ready" took no input
 * at all — so the rail promised five steps when only four ever asked for anything.
 * Counting a screen the customer never fills in makes the flow look longer than it
 * is, which is the one thing a signup rail must not do.
 */
export const ONBOARDING_RAIL = [
  { key: "ACCOUNT", label: "Account" },
  { key: "VERIFY", label: "Verify" },
  { key: "PROFILE", label: "About you" },
  { key: "COMPLETE", label: "Ready" },
] as const;

export type RailStep = (typeof ONBOARDING_RAIL)[number]["key"];

export function StepRail({ current }: { current: RailStep }) {
  const currentIndex = ONBOARDING_RAIL.findIndex((s) => s.key === current);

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
        Step {currentIndex + 1} of {ONBOARDING_RAIL.length}: {ONBOARDING_RAIL[currentIndex]?.label}
      </p>
    </nav>
  );
}
