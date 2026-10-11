import type { SessionStatus } from "./store.js";

export type LegacyCustomerStatus = "AI" | "WAITING_AGENT" | "WITH_AGENT" | "CLOSED";

const LEGACY: Record<SessionStatus, LegacyCustomerStatus> = {
  AI_ACTIVE: "AI",
  ESCALATION_PENDING: "WAITING_AGENT",
  HUMAN_ACTIVE: "WITH_AGENT",
  RESOLVED: "CLOSED",
};

/**
 * Customer contract v2 is additive: `status` remains the released-client value while `state`
 * exposes the authoritative lifecycle. Staff APIs use the authoritative state directly.
 */
export function customerStateContract(state: SessionStatus): {
  status: LegacyCustomerStatus;
  state: SessionStatus;
  contractVersion: 2;
} {
  return { status: LEGACY[state], state, contractVersion: 2 };
}
