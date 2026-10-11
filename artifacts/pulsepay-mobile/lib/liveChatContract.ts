export type ChatSessionStatus =
  | 'AI_ACTIVE'
  | 'ESCALATION_PENDING'
  | 'HUMAN_ACTIVE'
  | 'RESOLVED';
export type LegacyChatStatus = 'AI' | 'WAITING_AGENT' | 'WITH_AGENT' | 'CLOSED';

const LEGACY_STATE: Record<LegacyChatStatus, ChatSessionStatus> = {
  AI: 'AI_ACTIVE',
  WAITING_AGENT: 'ESCALATION_PENDING',
  WITH_AGENT: 'HUMAN_ACTIVE',
  CLOSED: 'RESOLVED',
};

export function parseLiveChatState(value: unknown, fallback?: unknown): ChatSessionStatus {
  const candidate = String(value ?? fallback ?? 'AI_ACTIVE');
  if (candidate in LEGACY_STATE) return LEGACY_STATE[candidate as LegacyChatStatus];
  if (['AI_ACTIVE', 'ESCALATION_PENDING', 'HUMAN_ACTIVE', 'RESOLVED'].includes(candidate)) {
    return candidate as ChatSessionStatus;
  }
  return 'AI_ACTIVE';
}

export function normaliseLiveChatSession<T extends { status?: unknown; state?: unknown }>(
  session: T,
): T & { status: ChatSessionStatus } {
  return { ...session, status: parseLiveChatState(session.state, session.status) };
}
