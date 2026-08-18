/**
 * Badge, and the status badge built on it.
 *
 * `StatusBadge` takes a RAW domain status and derives both its tone and its label from the
 * tested mapping in `lib/status.ts`, so no page can choose the wrong colour for a money
 * state. A caller cannot pass a tone — that is the point: "which colour is `processing`" is
 * answered once, in a tested table, not per page.
 *
 * The dot is not decoration either: colour alone must never be the sole carrier of meaning
 * (WCAG 1.4.1), so every badge also shows its label as text.
 */
import type { ReactNode } from "react";
import { variantClass } from "../lib/cx.js";
import { type Tone, labelForStatus, toneForStatus } from "../lib/status.js";

export interface BadgeProps {
  readonly tone?: Tone;
  readonly size?: "sm" | "md";
  /** A leading dot, for a status. Off for a plain count or label. */
  readonly dot?: boolean;
  readonly children: ReactNode;
  readonly className?: string;
}

export function Badge({ tone = "neutral", size = "sm", dot = false, children, className }: BadgeProps) {
  return (
    <span className={variantClass("pp-badge", { tone, size }, className)}>
      {dot ? <span className="pp-badge__dot" aria-hidden="true" /> : null}
      {children}
    </span>
  );
}

export interface StatusBadgeProps {
  /** The status exactly as the API reported it, e.g. `awaiting_settlement`. */
  readonly status: string;
  readonly size?: "sm" | "md";
  readonly className?: string;
}

export function StatusBadge({ status, size = "sm", className }: StatusBadgeProps) {
  return (
    <Badge tone={toneForStatus(status)} size={size} dot className={className}>
      {labelForStatus(status)}
    </Badge>
  );
}

/**
 * The sandbox / live indicator.
 *
 * Deliberately its own component with its own tokens. A merchant must never confuse test
 * money with real money, so this is visually distinct everywhere it appears, and it says
 * the word rather than relying on a colour.
 */
export function EnvironmentBadge({ live }: { readonly live: boolean }) {
  return (
    <span className={variantClass("pp-env", { mode: live ? "live" : "sandbox" })}>
      <span className="pp-env__dot" aria-hidden="true" />
      {live ? "Live" : "Sandbox"}
    </span>
  );
}
