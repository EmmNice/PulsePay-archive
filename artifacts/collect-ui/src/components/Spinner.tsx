/**
 * Spinner.
 *
 * Decorative by default (`aria-hidden`), because it usually sits inside a control that has
 * already announced itself busy — two announcements for one state is noise. Pass a `label`
 * only when the spinner is the sole indication that something is happening.
 */
import { variantClass } from "../lib/cx.js";

export interface SpinnerProps {
  readonly size?: "xs" | "sm" | "md" | "lg";
  /** Announced to assistive technology. Omit when a parent already conveys the busy state. */
  readonly label?: string;
  readonly className?: string;
}

export function Spinner({ size = "sm", label, className }: SpinnerProps) {
  return (
    <span
      className={variantClass("pp-spinner", { size }, className)}
      role={label ? "status" : undefined}
      aria-hidden={label ? undefined : true}
    >
      {label ? <span className="pp-sr-only">{label}</span> : null}
    </span>
  );
}
