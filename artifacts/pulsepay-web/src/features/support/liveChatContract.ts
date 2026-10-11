export type SessionStatus = "AI_ACTIVE" | "ESCALATION_PENDING" | "HUMAN_ACTIVE" | "RESOLVED";
export type LegacySessionStatus = "AI" | "WAITING_AGENT" | "WITH_AGENT" | "CLOSED";

const LEGACY_STATE: Record<LegacySessionStatus, SessionStatus> = {
  AI: "AI_ACTIVE",
  WAITING_AGENT: "ESCALATION_PENDING",
  WITH_AGENT: "HUMAN_ACTIVE",
  CLOSED: "RESOLVED",
};

export function parseLiveChatState(value: unknown, fallback?: unknown): SessionStatus {
  const candidate = String(value ?? fallback ?? "AI_ACTIVE");
  if (candidate in LEGACY_STATE) return LEGACY_STATE[candidate as LegacySessionStatus];
  return ["AI_ACTIVE", "ESCALATION_PENDING", "HUMAN_ACTIVE", "RESOLVED"].includes(candidate)
    ? candidate as SessionStatus
    : "AI_ACTIVE";
}

export function normaliseLiveChatSession<T extends { status?: unknown; state?: unknown }>(
  session: T,
): T & { status: SessionStatus } {
  return { ...session, status: parseLiveChatState(session.state, session.status) };
}
