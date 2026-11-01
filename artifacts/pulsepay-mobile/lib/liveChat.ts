import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, type AppStateStatus } from 'react-native';

import { api, API_BASE } from '@/lib/api';
import {
  normaliseLiveChatSession as normaliseSession,
  parseLiveChatState as parseState,
  type ChatSessionStatus,
} from '@/lib/liveChatContract';

export type { ChatSessionStatus } from '@/lib/liveChatContract';
export type ChatAuthor = 'customer' | 'assistant' | 'agent' | 'system';

export interface LiveChatSession {
  id: number;
  status: ChatSessionStatus;
  title: string | null;
  preview: string | null;
  agentName: string | null;
  /** The agent's own photo, when they have added one in the admin panel. */
  agentPhotoUrl?: string | null;
  /** What the server has collected; `humanRequested` brings up the support form. */
  triage?: { humanRequested?: boolean } | null;
  waitingSince: string | null;
  claimedAt: string | null;
  closedAt: string | null;
  updatedAt: string;
}

export interface LiveChatMessage {
  id: number;
  seq: number;
  author: ChatAuthor;
  authorName: string | null;
  text: string;
  createdAt: string;
}

function newClientToken(): string {
  return `c-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

export interface UseLiveChat {
  session: LiveChatSession | null;
  sessions: LiveChatSession[];
  messages: LiveChatMessage[];
  live: boolean;
  loading: boolean;
  sending: boolean;
  waiting: boolean;
  connected: boolean;
  closed: boolean;
  loadError: string | null;
  send: (text: string) => Promise<{ handover: boolean; degraded: boolean } | null>;
  startNew: () => Promise<void>;
  reload: () => Promise<void>;
  refreshSessions: () => Promise<void>;
  openSession: (id: number) => Promise<void>;
  noteDraftChanged: () => void;
}

export function useLiveChat(): UseLiveChat {
  const [session, setSession] = useState<LiveChatSession | null>(null);
  const [sessions, setSessions] = useState<LiveChatSession[]>([]);
  const [messages, setMessages] = useState<LiveChatMessage[]>([]);
  const [live, setLive] = useState(false);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const lastSeq = useRef(0);
  const sessionId = useRef<number | null>(null);
  const syncVersion = useRef(0);
  const pendingSend = useRef<{ text: string; token: string } | null>(null);

  const absorb = useCallback((incoming: LiveChatMessage[]) => {
    if (!incoming || incoming.length === 0) return;
    setMessages((prev) => {
      const bySeq = new Map(prev.map((m) => [m.seq, m]));
      for (const m of incoming) {
        if (m && Number.isFinite(m.seq) && typeof m.text === 'string') bySeq.set(m.seq, m);
      }
      const merged = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
      for (const m of merged) lastSeq.current = Math.max(lastSeq.current, m.seq);
      return merged;
    });
  }, []);

  const load = useCallback(
    async (id: number) => {
      sessionId.current = id;
      const version = ++syncVersion.current;
      lastSeq.current = 0;
      setMessages([]);
      const { session: s, messages: m } = await api.get<{
        session: LiveChatSession;
        messages: LiveChatMessage[];
      }>(`/api/support/chat/sessions/${id}`);
      const normalised = normaliseSession(s);
      if (sessionId.current !== id || syncVersion.current !== version) return normalised;
      setSession(normalised);
      absorb(m ?? []);
      setLoadError(null);
      return normalised;
    },
    [absorb],
  );

  const open = useCallback(
    async (fresh = false) => {
      const { session: s } = await api.post<{ session: LiveChatSession }>(
        '/api/support/chat/sessions',
        fresh ? { fresh: true } : {},
      );
      return load(s.id);
    },
    [load],
  );

  const refreshSessions = useCallback(async () => {
    try {
      const { sessions: list } = await api.get<{ sessions: LiveChatSession[] }>(
        '/api/support/chat/sessions',
      );
      setSessions((list ?? []).map(normaliseSession));
    } catch (error) {
      setLoadError(errorMessage(error, 'Could not load your previous chats.'));
      throw error;
    }
  }, []);

  const openSession = useCallback(
    async (id: number) => {
      setLoading(true);
      try {
        await load(id);
      } catch (error) {
        setLoadError(errorMessage(error, 'Could not load that chat.'));
        throw error;
      } finally {
        setLoading(false);
      }
    },
    [load],
  );

  const reload = useCallback(async () => {
    const id = sessionId.current;
    if (!id) return;
    const version = ++syncVersion.current;
    try {
      const { session: s, messages: m } = await api.get<{
        session: LiveChatSession;
        messages: LiveChatMessage[];
      }>(`/api/support/chat/sessions/${id}?sinceSeq=${lastSeq.current}`);
      if (sessionId.current !== id || syncVersion.current !== version) return;
      setSession(normaliseSession(s));
      absorb(m ?? []);
      setLoadError(null);
    } catch (error) {
      if (sessionId.current !== id || syncVersion.current !== version) return;
      setLoadError(errorMessage(error, 'Live chat updates are temporarily unavailable.'));
      throw error;
    }
  }, [absorb]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void refreshSessions().catch(() => undefined);
    open()
      .catch((error) => {
        if (!cancelled) setLoadError(errorMessage(error, 'Could not open support chat.'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, refreshSessions]);

  useEffect(() => {
    const id = session?.id;
    if (!id || session.status === 'RESOLVED') {
      setLive(false);
      return;
    }

    let socket: WebSocket | null = null;
    let closing = false;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let ping: ReturnType<typeof setInterval> | null = null;

    const connect = async () => {
      if (closing) return;
      try {
        const { ticket } = await api.post<{ ticket: string }>(
          `/api/support/chat/sessions/${id}/ticket`,
          {},
        );
        if (closing || !ticket) return;

        const base = (API_BASE || '').replace(/^http/, 'ws') || 'wss://pulsepay.com.ng';
        const url = `${base}/api/support/chat/socket?ticket=${encodeURIComponent(ticket)}&sinceSeq=${lastSeq.current}`;
        socket = new WebSocket(url);

        socket.onopen = () => {
          if (sessionId.current !== id) {
            socket?.close();
            return;
          }
          attempt = 0;
          ping = setInterval(() => {
            try {
              socket?.send(JSON.stringify({ t: 'ping' }));
            } catch {
              // The close handler switches to REST polling and reconnects.
            }
          }, 25_000);
        };

        socket.onmessage = (event) => {
          try {
            const frame = JSON.parse(String((event as any).data));
            const frameSessionId = frame.sessionId ?? frame.message?.sessionId;
            if (sessionId.current !== id || (frameSessionId != null && frameSessionId !== id)) return;
            if (frame.t === 'hello') {
              ++syncVersion.current;
              setSession((s) =>
                s ? { ...s, status: parseState(frame.state, frame.status), agentName: frame.agentName, agentPhotoUrl: frame.agentPhotoUrl ?? s.agentPhotoUrl ?? null } : s,
              );
              setLive(true);
            }
            if (frame.t === 'message') {
              ++syncVersion.current;
              absorb([frame.message]);
            }
            if (frame.t === 'status') {
              ++syncVersion.current;
              setSession((s) =>
                s ? { ...s, status: parseState(frame.state, frame.status), agentName: frame.agentName, agentPhotoUrl: frame.agentPhotoUrl ?? s.agentPhotoUrl ?? null } : s,
              );
            }
          } catch {
            // Ignore one malformed frame without interrupting later delivery.
          }
        };

        socket.onclose = () => {
          if (sessionId.current === id) setLive(false);
          if (ping) clearInterval(ping);
          if (closing) return;
          const delay = Math.min(1_000 * 2 ** attempt++, 20_000);
          timer = setTimeout(connect, delay);
        };
      } catch {
        setLive(false);
        if (closing) return;
        const delay = Math.min(1_000 * 2 ** attempt++, 20_000);
        timer = setTimeout(connect, delay);
      }
    };

    void connect();

    const onAppState = (state: AppStateStatus) => {
      if (state !== 'active') return;
      void reload().catch(() => undefined);
      if (socket?.readyState !== WebSocket.OPEN) {
        attempt = 0;
        void connect();
      }
    };
    const subscription = AppState.addEventListener('change', onAppState);

    return () => {
      closing = true;
      if (timer) clearTimeout(timer);
      if (ping) clearInterval(ping);
      subscription.remove();
      socket?.close();
    };
  }, [session?.id, session?.status, absorb, reload]);

  // The ticketed socket is the fast path. REST deltas are the recovery path while disconnected,
  // including on refresh before the socket opens and whenever a proxy/device drops WebSockets.
  useEffect(() => {
    if (live || !session?.id || session.status === 'RESOLVED') return;
    let cancelled = false;
    const tick = async () => {
      try {
        await reload();
      } catch {
        // reload exposes the error; the interval keeps recovery automatic.
      }
    };
    void tick();
    const timer = setInterval(() => {
      if (!cancelled) void tick();
    }, 4_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [live, session?.id, session?.status, reload]);

  const send = useCallback(
    async (text: string) => {
      const body = text.trim();
      if (!body) return null;
      let id = sessionId.current;
      if (!id) {
        const s = await open();
        id = s.id;
      }
      const logicalSend =
        pendingSend.current?.text === body
          ? pendingSend.current
          : { text: body, token: newClientToken() };
      pendingSend.current = logicalSend;
      setSending(true);
      try {
        const res = await api.post<{
          message: LiveChatMessage;
          reply?: string;
          handover?: boolean;
          degraded?: boolean;
          session: LiveChatSession;
        }>(`/api/support/chat/sessions/${id}/messages`, {
          text: body,
          clientToken: logicalSend.token,
        });

        if (res.message) absorb([res.message]);
        if (res.session) setSession(normaliseSession(res.session));
        if (res.reply) await reload().catch(() => undefined);
        pendingSend.current = null;
        setLoadError(null);
        return { handover: res.handover === true, degraded: res.degraded === true };
      } finally {
        setSending(false);
      }
    },
    [absorb, open, reload],
  );

  const startNew = useCallback(async () => {
    sessionId.current = null;
    ++syncVersion.current;
    pendingSend.current = null;
    lastSeq.current = 0;
    setMessages([]);
    setSession(null);
    setLoading(true);
    try {
      // `true` asks the server for a genuinely new thread; a HUMAN_ACTIVE thread remains authoritative.
      await open(true);
      await refreshSessions();
      setLoadError(null);
    } catch (error) {
      setLoadError(errorMessage(error, 'Could not start a new chat.'));
      throw error;
    } finally {
      setLoading(false);
    }
  }, [open, refreshSessions]);

  const noteDraftChanged = useCallback(() => {
    pendingSend.current = null;
  }, []);

  return {
    session,
    sessions,
    messages,
    live,
    loading,
    sending,
    refreshSessions,
    openSession,
    waiting: session?.status === 'ESCALATION_PENDING',
    connected: session?.status === 'HUMAN_ACTIVE',
    closed: session?.status === 'RESOLVED',
    loadError,
    send,
    startNew,
    reload,
    noteDraftChanged,
  };
}
