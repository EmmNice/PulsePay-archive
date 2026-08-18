/**
 * Mapping a domain status onto a visual tone.
 *
 * THIS IS NOT DECORATION. The tone a status renders in is how a merchant reads their money
 * at a glance, so the mapping is a tested table rather than a colour chosen per component.
 *
 * THE RULE THAT MATTERS MOST: an INDETERMINATE outcome is `pending`, never `warning` and
 * never `danger`. The backend goes to considerable lengths to distinguish "we do not yet
 * know" from "this failed" — a 202 that is never presented as a failure — and colouring it
 * amber or red in the UI would undo that at the last step, telling a merchant something
 * broke when the money may well be on its way.
 *
 * Equally: `settled` is not "more successful" than `successful`. They are different facts
 * (verified vs paid out), so they get different tones rather than a brighter green.
 */

/** The visual tones the design system knows. Maps 1:1 onto semantic token groups. */
export type Tone = "neutral" | "info" | "success" | "warning" | "danger" | "pending";

/**
 * Payment and transaction statuses, as the API reports them.
 *
 * A status the table does not know maps to `neutral` rather than throwing — an unknown
 * status should render plainly, not crash a merchant's transaction list.
 */
const STATUS_TONES: Readonly<Record<string, Tone>> = {
  // -- lifecycle, before money
  created: "neutral",
  initialized: "neutral",
  pending: "pending",
  processing: "pending",
  // "requires action" is a state the payer must resolve; informational, not a failure.
  requires_action: "info",

  // -- money arrived
  succeeded: "success",
  successful: "success",

  // -- money did not arrive
  failed: "danger",
  cancelled: "neutral",
  expired: "neutral",
  abandoned: "neutral",

  // -- money went back
  reversed: "warning",
  refunded: "warning",
  partially_refunded: "warning",
  chargeback: "danger",
  disputed: "danger",

  // -- settlement
  awaiting_settlement: "pending",
  settling: "pending",
  settled: "info",
  flagged: "warning",

  // -- exception queues
  open: "warning",
  resolved: "success",
  returned: "neutral",
  written_off: "neutral",

  // -- webhook delivery
  succeeded_delivery: "success",
  exhausted: "danger",
  retrying: "pending",
};

export function toneForStatus(status: string): Tone {
  return STATUS_TONES[status.toLowerCase()] ?? "neutral";
}

/**
 * A human label for a machine status.
 *
 * `awaiting_settlement` becomes "Awaiting settlement", not "AWAITING_SETTLEMENT" — a raw
 * enum in a merchant's interface is an internal detail leaking into a customer surface.
 */
export function labelForStatus(status: string): string {
  const words = status.replace(/[_-]+/g, " ").trim();
  if (words.length === 0) return "Unknown";
  return words.charAt(0).toUpperCase() + words.slice(1).toLowerCase();
}

/**
 * Whether a status means "the outcome is not yet known".
 *
 * Used to decide whether to show a "we are verifying this" explanation rather than leaving a
 * merchant to guess why an amount is not in their balance yet.
 */
export function isIndeterminate(status: string): boolean {
  return toneForStatus(status) === "pending";
}
