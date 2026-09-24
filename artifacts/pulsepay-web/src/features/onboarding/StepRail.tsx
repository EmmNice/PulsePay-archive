import { Check } from "lucide-react";

export const ONBOARDING_RAIL = [
  { key: "ACCOUNT", label: "Account" },
  { key: "VERIFY", label: "Verify" },
  { key: "PROFILE", label: "About you" },
] as const;

export type RailStep = (typeof ONBOARDING_RAIL)[number]["key"] | "COMPLETE";

export function StepRail({ current }: { current: RailStep }) {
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
              {}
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
