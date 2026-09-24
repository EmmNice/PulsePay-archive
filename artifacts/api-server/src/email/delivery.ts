import { emailConfig } from "./config.js";
import type { EmailDeliveryMode } from "./config.js";

export interface DeliveryInputs {
  mode: EmailDeliveryMode;
  to: string;
  sandboxRecipient?: string;
}

export type DeliveryDecision =
  | { action: "send"; to: string }
  | { action: "redirect"; to: string; originalTo: string }
  | { action: "block"; reason: string };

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

  if (sink.toLowerCase() === to.toLowerCase()) return { action: "send", to };

  return { action: "redirect", to: sink, originalTo: to };
}

export function sandboxSubject(subject: string, originalTo: string): string {
  return `[sandbox → ${originalTo}] ${subject}`;
}

export function resolveDeliveryFromConfig(to: string): DeliveryDecision {
  return resolveDelivery({
    mode: emailConfig.deliveryMode,
    to,
    sandboxRecipient: emailConfig.sandboxRecipient,
  });
}
