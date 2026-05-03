import { useEffect, useRef, useState, useCallback } from "react";

export interface ChatMessage {
  id: number;
  roomId: number;
  senderId: string;
  senderName: string;
  isAdmin: boolean;
  message: string;
  isRead: boolean;
  createdAt: string;
}

export interface ChatRoom {
  id: number;
  userId: string;
  status: string;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  lastMessage: ChatMessage | null;
  unreadCount: number;
  updatedAt: string;
}

type MsgHandler = (msg: any) => void;

function getWsUrl() {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}/ws/chat`;
}

export function useChat(userId: string, userName: string, isAdmin: boolean) {
  const wsRef = useRef<WebSocket | null>(null);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const handlersRef = useRef<MsgHandler[]>([]);
  const reconnectRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryCountRef = useRef(0);
  const maxRetriesRef = useRef(10);

  const addHandler = useCallback((fn: MsgHandler) => {
    handlersRef.current.push(fn);
    return () => { handlersRef.current = handlersRef.current.filter(h => h !== fn); };
  }, []);

  const send = useCallback((data: object) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(data));
    }
  }, []);

  useEffect(() => {
    if (!userId) return;

    function connect() {
      try {
        const ws = new WebSocket(getWsUrl());
        wsRef.current = ws;

        ws.onopen = () => {
          console.log("[Chat] Connected to WebSocket");
          setConnected(true);
          setError(null);
          retryCountRef.current = 0;
          ws.send(JSON.stringify({ type: "auth", userId, userName, isAdmin }));
        };

        ws.onmessage = (e) => {
          try {
            const msg = JSON.parse(e.data);
            handlersRef.current.forEach(h => h(msg));
          } catch (err) {
            console.error("[Chat] Failed to parse message:", err);
          }
        };

        ws.onclose = () => {
          console.log("[Chat] WebSocket closed");
          setConnected(false);
          retryCountRef.current++;
          
          if (retryCountRef.current <= maxRetriesRef.current) {
            const delay = Math.min(3000 * retryCountRef.current, 30000);
            console.log(`[Chat] Reconnecting in ${delay}ms (attempt ${retryCountRef.current}/${maxRetriesRef.current})`);
            reconnectRef.current = setTimeout(connect, delay);
          } else {
            console.error("[Chat] Max reconnection attempts reached");
            setError("Support chat is currently unavailable. Please try again later.");
          }
        };

        ws.onerror = (event) => {
          console.error("[Chat] WebSocket error:", event);
          setError("Support chat is currently unavailable. Please try again later.");
          ws.close();
        };
      } catch (err) {
        console.error("[Chat] Failed to create WebSocket:", err);
        setError("Support chat is currently unavailable. Please try again later.");
      }
    }

    connect();
    return () => {
      if (reconnectRef.current) clearTimeout(reconnectRef.current);
      wsRef.current?.close();
    };
  }, [userId, userName, isAdmin]);

  const joinRoom = useCallback((roomId: number) => send({ type: "join_room", roomId }), [send]);
  const sendMessage = useCallback((roomId: number, message: string) => send({ type: "message", roomId, message }), [send]);
  const sendTyping = useCallback((roomId: number) => send({ type: "typing", roomId }), [send]);
  const getRooms = useCallback(() => send({ type: "get_rooms" }), [send]);

  return { connected, error, joinRoom, sendMessage, sendTyping, getRooms, addHandler };
}
