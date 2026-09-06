/**
 * Who a non-production deployment is allowed to email.
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS EXISTS
 *
 * Nothing in this codebase stood between a developer's laptop and a real
 * customer's inbox. `sendEmail` sent whatever it was handed, wherever it was
 * addressed, as long as `RESEND_API_KEY` was present — and the only reason that
 * has not yet gone wrong is that the key is usually absent locally, which is a
 * habit rather than a control. Copy one production variable into a `.env` to debug
 * a delivery problem and the next test run mails live users; restore a production
 * dump into staging and the seeded addresses are real people.
 *
 * The failure is silent in the direction that matters. A blocked email is noticed
 * by a developer in a log line. A sent one is noticed by a customer.
 *
 * ── WHY A PURE FUNCTION ──────────────────────────────────────────────────────
 *
 * `resolveDelivery` takes the environment as an argument and returns a decision.
 * It does not read `process.env`, it does not log, and it does not send. That is
 * what makes "staging redirects, production does not, and an unconfigured sandbox
 * refuses" testable as a table of cases instead of as a mail-server integration
 * test, and it is why the rule can be asserted without a provider, a key or a
 * network.
 */

import { emailConfig } from "./config.js";
import type { EmailDeliveryMode } from "./config.js";

export interface DeliveryInputs {
  mode: EmailDeliveryMode;
  /** The address the caller asked for. */
  to: string;
  /** `EMAIL_SANDBOX_RECIPIENT`, when set. */
  sandboxRecipient?: string;
}

export type DeliveryDecision =
  /** Send to `to` as addressed. */
  | { action: "send"; to: string }
  /** Send, but to someone else. `originalTo` is preserved for the subject tag. */
  | { action: "redirect"; to: string; originalTo: string }
  /** Do not send. `reason` is operator-facing. */
  | { action: "block"; reason: string };

/**
 * Decide what happens to one message.
 *
 * Note that `test` behaves like `live`. That is deliberate and it is not a hole:
 * the unit suite drives a stubbed `fetch`, so "delivery" in that mode reaches a
 * function in the same process. Blocking there would mean the guard is the only
 * thing the mailer tests can observe — every assertion about subjects, bodies,
 * threading headers and provider payloads would be testing this file instead. The
 * protection has to hold where mail can actually leave the machine, and in `test`
 * it cannot.
 */
export function resolveDelivery(inputs: DeliveryInputs): DeliveryDecision {
  const to = inputs.to?.trim() ?? "";
  if (!to) return { action: "block", reason: "no recipient" };

  if (inputs.mode === "live" || inputs.mode === "test") {
    return { action: "send", to };
  }

  const sink = inputs.sandboxRecipient?.trim();
  if (!sink) {
    return {
      action: "block",
      reason:
        "delivery mode is sandbox and EMAIL_SANDBOX_RECIPIENT is not set — refusing to mail a real address from a non-production deployment",
    };
  }

  // Already going to the sink: redirecting it again would relabel the subject of a
  // message the operator addressed to themselves on purpose.
  if (sink.toLowerCase() === to.toLowerCase()) return { action: "send", to };

  return { action: "redirect", to: sink, originalTo: to };
}

/**
 * The subject line a redirected message carries.
 *
 * The intended recipient goes in the subject because it is the one field visible in
 * every inbox list. A staging mailbox collecting redirected mail from many test
 * users is unreadable without it — twenty messages titled "Debit Alert" with no
 * indication of whose account they concern.
 */
export function sandboxSubject(subject: string, originalTo: string): string {
  return `[sandbox → ${originalTo}] ${subject}`;
}

/** Convenience wrapper that reads the live configuration. */
export function resolveDeliveryFromConfig(to: string): DeliveryDecision {
  return resolveDelivery({
    mode: emailConfig.deliveryMode,
    to,
    sandboxRecipient: emailConfig.sandboxRecipient,
  });
}
