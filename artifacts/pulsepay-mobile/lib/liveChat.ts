import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, type AppStateStatus } from 'react-native';

import { api, API_BASE } from '@/lib/api';

export type ChatSessionStatus = 'AI' | 'WAITING_AGENT' | 'WITH_AGENT' | 'CLOSED';
export type ChatAuthor = 'customer' | 'assistant' | 'agent' | 'system';

export interface LiveChatSession {
  id: number;
  status: ChatSessionStatus;
  title: string | null;
  preview: string | null;
  agentName: string | null;
  waitingSince: string | null;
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

export interface UseLiveChat {
  session: LiveChatSession | null;
  sessions: LiveChatSession[];
  messages: LiveChatMessage[];
  live: boolean;
  loading: boolean;
  sending: boolean;
  withAssistant: boolean;
  withAgent: boolean;
  closed: boolean;
  send: (text: string) => Promise<{ handover: boolean; degraded: boolean } | null>;
  requestAgent: () => Promise<void>;
  startNew: () => Promise<void>;
  reload: () => Promise<void>;
  refreshSessions: () => Promise<void>;
  openSession: (id: number) => Promise<void>;
}

export function useLiveChat(): UseLiveChat {
  const [session, setSession] = useState<LiveChatSession | null>(null);
  const [sessions, setSessions] = useState<LiveChatSession[]>([]);
  const [messages, setMessages] = useState<LiveChatMessage[]>([]);
  const [live, setLive] = useState(false);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);

  const lastSeq = useRef(0);
  const sessionId = useRef<number | null>(null);

  const absorb = useCallback((incoming: LiveChatMessage[]) => {
    if (!incoming || incoming.length === 0) return;
    setMessages((prev) => {
      const bySeq = new Map(prev.map((m) => [m.seq, m]));
      for (const m of incoming) bySeq.set(m.seq, m);
      const merged = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
      for (const m of merged) lastSeq.current = Math.max(lastSeq.current, m.seq);
      return merged;
    });
  }, []);

  const load = useCallback(
    async (id: number) => {
      sessionId.current = id;
      lastSeq.current = 0;
      setMessages([]);
      const { session: s, messages: m } = await api.get<{
        session: LiveChatSession;
        messages: LiveChatMessage[];
      }>(`/api/support/chat/sessions/${id}`);
      setSession(s);
      absorb(m ?? []);
      return s;
    },
    [absorb],
  );

  const open = useCallback(async () => {
    const { session: s } = await api.post<{ session: LiveChatSession }>(
      '/api/support/chat/sessions',
      {},
    );
    return load(s.id);
  }, [load]);

  const refreshSessions = useCallback(async () => {
    try {
      const { sessions: list } = await api.get<{ sessions: LiveChatSession[] }>(
        '/api/support/chat/sessions',
      );
      setSessions(list ?? []);
    } catch {
    }
  }, []);

  const openSession = useCallback(
    async (id: number) => {
      setLoading(true);
      try {
        await load(id);
      } finally {
        setLoading(false);
      }
    },
    [load],
  );

  const reload = useCallback(async () => {
    const id = sessionId.current;
    if (!id) return;
    const { session: s, messages: m } = await api.get<{
      session: LiveChatSession;
      messages: LiveChatMessage[];
    }>(`/api/support/chat/sessions/${id}?sinceSeq=${lastSeq.current}`);
    setSession(s);
    absorb(m ?? []);
  }, [absorb]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void refreshSessions();
    open()
      .catch(() => {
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
    if (!id || session?.status === 'CLOSED') {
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
          attempt = 0;
          setLive(true);
          ping = setInterval(() => {
            try {
              socket?.send(JSON.stringify({ t: 'ping' }));
            } catch {
            }
          }, 25_000);
        };

        socket.onmessage = (event) => {
          try {
            const frame = JSON.parse(String((event as any).data));
            if (frame.t === 'message') absorb([frame.message]);
            if (frame.t === 'status') {
              setSession((s) => (s ? { ...s, status: frame.status, agentName: frame.agentName } : s));
            }
          } catch {
          }
        };

        socket.onclose = () => {
          setLive(false);
          if (ping) clearInterval(ping);
          if (closing) return;
          const delay = Math.min(1_000 * 2 ** attempt++, 20_000);
          timer = setTimeout(connect, delay);
        };
      } catch {
        if (closing) return;
        const delay = Math.min(1_000 * 2 ** attempt++, 20_000);
        timer = setTimeout(connect, delay);
      }
    };

    void connect();

    const onAppState = (state: AppStateStatus) => {
      if (state !== 'active') return;
      void reload();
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

  const send = useCallback(
    async (text: string) => {
      const body = text.trim();
      if (!body) return null;
      let id = sessionId.current;
      if (!id) {
        const s = await open();
        id = s.id;
      }
      setSending(true);
      try {
        const res = await api.post<{
          message: LiveChatMessage;
          reply?: string;
          handover?: boolean;
          degraded?: boolean;
          session: LiveChatSession;
        }>(`/api/support/chat/sessions/${id}/messages`, { text: body, clientToken: newClientToken() });

        if (res.message) absorb([res.message]);
        if (res.session) setSession(res.session);
        if (res.reply) await reload();
        return { handover: res.handover === true, degraded: res.degraded === true };
      } finally {
        setSending(false);
      }
    },
    [absorb, open, reload],
  );

  const requestAgent = useCallback(async () => {
    const id = sessionId.current;
    if (!id) return;
    const { session: s } = await api.post<{ session: LiveChatSession }>(
      `/api/support/chat/sessions/${id}/request-agent`,
      {},
    );
    setSession(s);
    await reload();
  }, [reload]);

  const startNew = useCallback(async () => {
    sessionId.current = null;
    lastSeq.current = 0;
    setMessages([]);
    setSession(null);
    setLoading(true);
    try {
      await open();
      await refreshSessions();
    } finally {
      setLoading(false);
    }
  }, [open, refreshSessions]);

  return {
    session,
    sessions,
    messages,
    live,
    loading,
    sending,
    refreshSessions,
    openSession,
    withAssistant: session?.status === 'AI',
    withAgent: session?.status === 'WAITING_AGENT' || session?.status === 'WITH_AGENT',
    closed: session?.status === 'CLOSED',
    send,
    requestAgent,
    startNew,
    reload,
  };
}
