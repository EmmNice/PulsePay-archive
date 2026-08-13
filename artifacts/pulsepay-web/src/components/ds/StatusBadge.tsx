import * as React from "react";
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  CircleDashed,
  Clock3,
  Info,
  Loader2,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Snowflake,
  Undo2,
  XCircle,
} from "lucide-react";

import { cn } from "@/lib/utils";

/**
 * The single status renderer for PulsePay.
 *
 * Every status pill in the product must come from here. The colour, icon and
 * customer-facing wording for a given backend status live in exactly one
 * place, so "pending" can never look like success on one screen and like a
 * failure on another.
 *
 * The keys below are the values the backend actually emits — taken from
 * `lib/db/src/schema/schema.ts` and the API route handlers, not invented:
 *
 *   transactions.status      pending | completed | failed | processing | refunded
 *   transfer OTP gate        PENDING_OTP
 *   bill delivery result     delivered | unconfigured | refunded
 *   reversals                represented as transactions.type === "REVERSAL"
 *   virtual_cards.status     active | frozen | terminated
 *   disputes.status          OPEN | INVESTIGATING | RESOLVED | REJECTED
 *   refundStatus             REQUESTED | REFUNDED | REJECTED
 *   KYC / wallet upgrade     Completed | Declined | PENDING_REVIEW
 *
 * Anything unrecognised renders neutrally with the raw value humanised, so a
 * new backend status degrades gracefully instead of showing a blank pill or,
 * worse, defaulting to "successful".
 */

export type StatusTone =
  | "success"
  | "pending"
  | "processing"
  | "failed"
  | "refunded"
  | "reversed"
  | "warning"
  | "info"
  | "neutral";

type ToneStyle = {
  /** Tailwind classes for the tinted pill. */
  pill: string;
  /** Tailwind classes for the solid pill. */
  solid: string;
  /** Tailwind class for the standalone dot. */
  dot: string;
  icon: React.ComponentType<{ className?: string }>;
  spin?: boolean;
};

const TONES: Record<StatusTone, ToneStyle> = {
  success: {
    pill: "bg-success-surface text-success",
    solid: "bg-success text-success-foreground",
    dot: "bg-success",
    icon: CheckCircle2,
  },
  pending: {
    pill: "bg-pending-surface text-pending",
    solid: "bg-pending text-pending-foreground",
    dot: "bg-pending",
    icon: Clock3,
  },
  processing: {
    pill: "bg-processing-surface text-processing",
    solid: "bg-processing text-processing-foreground",
    dot: "bg-processing",
    icon: Loader2,
    spin: true,
  },
  failed: {
    pill: "bg-destructive-surface text-destructive",
    solid: "bg-destructive text-destructive-foreground",
    dot: "bg-destructive",
    icon: XCircle,
  },
  refunded: {
    pill: "bg-refunded-surface text-refunded",
    solid: "bg-refunded text-refunded-foreground",
    dot: "bg-refunded",
    icon: Undo2,
  },
  reversed: {
    pill: "bg-reversed-surface text-reversed",
    solid: "bg-reversed text-reversed-foreground",
    dot: "bg-reversed",
    icon: RotateCcw,
  },
  warning: {
    pill: "bg-warning-surface text-warning",
    solid: "bg-warning text-warning-foreground",
    dot: "bg-warning",
    icon: AlertTriangle,
  },
  info: {
    pill: "bg-info-surface text-info",
    solid: "bg-info text-info-foreground",
    dot: "bg-info",
    icon: Info,
  },
  neutral: {
    pill: "bg-disabled-surface text-disabled-foreground",
    solid: "bg-disabled text-background",
    dot: "bg-disabled",
    icon: CircleDashed,
  },
};

type StatusMeta = {
  tone: StatusTone;
  label: string;
  /** Plain-language explanation shown in detail screens and tooltips. */
  help: string;
  icon?: React.ComponentType<{ className?: string }>;
};

const STATUS_MAP: Record<string, StatusMeta> = {
  /* --- transactions ------------------------------------------------------ */
  completed: { tone: "success", label: "Successful", help: "This transaction completed successfully." },
  success: { tone: "success", label: "Successful", help: "This transaction completed successfully." },
  successful: { tone: "success", label: "Successful", help: "This transaction completed successfully." },
  delivered: { tone: "success", label: "Delivered", help: "The service was delivered successfully." },
  paid: { tone: "success", label: "Paid", help: "Payment was received in full." },

  pending: { tone: "pending", label: "Pending", help: "We have sent this out and are waiting for confirmation. It usually clears within a few minutes." },
  pending_otp: { tone: "pending", label: "Awaiting OTP", help: "Enter the one-time code to authorise this transaction." },
  pending_review: { tone: "pending", label: "Under review", help: "Our team is reviewing this. We will update you once it is done." },
  queued: { tone: "pending", label: "Queued", help: "This is queued and will be processed shortly." },

  processing: { tone: "processing", label: "Processing", help: "This transaction is being processed right now." },
  in_progress: { tone: "processing", label: "Processing", help: "This transaction is being processed right now." },

  failed: { tone: "failed", label: "Failed", help: "This transaction did not go through. Any amount debited is returned to your balance." },
  error: { tone: "failed", label: "Failed", help: "This transaction did not go through." },
  declined: { tone: "failed", label: "Declined", help: "This was declined. See the reason below." },
  cancelled: { tone: "neutral", label: "Cancelled", help: "This transaction was cancelled before it completed." },
  canceled: { tone: "neutral", label: "Cancelled", help: "This transaction was cancelled before it completed." },
  expired: { tone: "neutral", label: "Expired", help: "This expired before it could be completed." },

  refunded: { tone: "refunded", label: "Refunded", help: "We could not deliver this service, so the full amount has been returned to your balance." },
  /* The bills engine returns "unconfigured" when a biller is not set up. The
     backend refunds in that case, so the customer must be told the money is
     back — never left looking like a silent failure. */
  unconfigured: { tone: "refunded", label: "Refunded", help: "This service is temporarily unavailable, so the full amount has been returned to your balance." },
  unvended: { tone: "refunded", label: "Refunded", help: "The service could not be delivered, so the full amount has been returned to your balance." },

  reversed: { tone: "reversed", label: "Reversed", help: "This transaction was reversed and the amount has been returned." },
  reversal: { tone: "reversed", label: "Reversal", help: "This entry reverses an earlier transaction." },

  /* --- refund requests --------------------------------------------------- */
  requested: { tone: "pending", label: "Refund requested", help: "Your refund request has been received." },
  rejected: { tone: "failed", label: "Rejected", help: "This request was not approved." },

  /* --- virtual cards ----------------------------------------------------- */
  active: { tone: "success", label: "Active", help: "This card is active and ready to use.", icon: ShieldCheck },
  frozen: { tone: "info", label: "Frozen", help: "This card is frozen. Payments will be declined until you unfreeze it.", icon: Snowflake },
  terminated: { tone: "neutral", label: "Terminated", help: "This card has been permanently closed and cannot be reused.", icon: Ban },
  blocked: { tone: "failed", label: "Blocked", help: "This card is blocked.", icon: Ban },
  inactive: { tone: "neutral", label: "Inactive", help: "This is not currently active." },

  /* --- KYC / verification ------------------------------------------------ */
  verified: { tone: "success", label: "Verified", help: "Your identity has been verified.", icon: ShieldCheck },
  unverified: { tone: "warning", label: "Not verified", help: "Verify your identity to unlock higher limits.", icon: ShieldAlert },
  submitted: { tone: "pending", label: "Submitted", help: "We have received your documents and are reviewing them." },

  /* --- disputes / tickets ------------------------------------------------ */
  open: { tone: "info", label: "Open", help: "This case is open." },
  investigating: { tone: "processing", label: "Investigating", help: "We are investigating this case." },
  resolved: { tone: "success", label: "Resolved", help: "This case has been resolved." },
  reopened: { tone: "warning", label: "Reopened", help: "This case has been reopened." },
  closed: { tone: "neutral", label: "Closed", help: "This case is closed." },

  /* --- system / ops ------------------------------------------------------ */
  ok: { tone: "success", label: "Operational", help: "Everything is working normally." },
  degraded: { tone: "warning", label: "Degraded", help: "This service is working but slower than usual." },
  discrepancy: { tone: "warning", label: "Discrepancy", help: "A mismatch was detected and needs review." },
  done: { tone: "success", label: "Done", help: "Completed." },
  processed: { tone: "success", label: "Processed", help: "Processed successfully." },
  skipped: { tone: "neutral", label: "Skipped", help: "This was skipped." },
};

/** Look up the customer-facing meaning of a backend status value. */
export function resolveStatus(status: string | null | undefined): StatusMeta {
  const key = String(status ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (key && STATUS_MAP[key]) return STATUS_MAP[key]!;
  const label = key
    ? key.replace(/_+/g, " ").replace(/^./, (c) => c.toUpperCase())
    : "Unknown";
  return { tone: "neutral", label, help: "" };
}

export function statusTone(status: string | null | undefined): StatusTone {
  return resolveStatus(status).tone;
}

export function statusLabel(status: string | null | undefined): string {
  return resolveStatus(status).label;
}

export function statusHelp(status: string | null | undefined): string {
  return resolveStatus(status).help;
}

export interface StatusBadgeProps extends React.HTMLAttributes<HTMLSpanElement> {
  status: string | null | undefined;
  /** Tinted pill (default) or solid fill for high-emphasis contexts. */
  appearance?: "pill" | "solid" | "dot";
  size?: "sm" | "md";
  /** Override the derived label, e.g. to show "Awaiting bank" for pending. */
  label?: string;
  showIcon?: boolean;
}

const StatusBadge = React.forwardRef<HTMLSpanElement, StatusBadgeProps>(
  (
    { status, appearance = "pill", size = "sm", label, showIcon = true, className, ...props },
    ref,
  ) => {
    const meta = resolveStatus(status);
    const tone = TONES[meta.tone];
    const Icon = meta.icon ?? tone.icon;
    const text = label ?? meta.label;

    if (appearance === "dot") {
      return (
        <span
          ref={ref}
          className={cn("inline-flex items-center gap-2", className)}
          {...props}
        >
          <span className={cn("h-2 w-2 shrink-0 rounded-full", tone.dot)} aria-hidden="true" />
          <span className="text-caption text-foreground">{text}</span>
          <span className="sr-only">Status: {text}</span>
        </span>
      );
    }

    return (
      <span
        ref={ref}
        className={cn(
          "inline-flex items-center gap-1.5 whitespace-nowrap rounded-full font-semibold",
          size === "sm" ? "text-micro px-2 py-0.5" : "text-caption px-2.5 py-1",
          appearance === "solid" ? tone.solid : tone.pill,
          className,
        )}
        {...props}
      >
        {showIcon && (
          <Icon
            className={cn(
              size === "sm" ? "h-3 w-3" : "h-3.5 w-3.5",
              "shrink-0",
              tone.spin && "animate-spin",
            )}
            aria-hidden="true"
          />
        )}
        <span className="sr-only">Status: </span>
        {text}
      </span>
    );
  },
);
StatusBadge.displayName = "StatusBadge";

export { StatusBadge };
