import type { PoolClient } from "pg";

import { pool } from "../../db.js";
import { customerStateContract, type LegacyCustomerStatus } from "./contract.js";
import { CHAT_NOTIFY_CHANNEL, messagesSince, sessionById, type ChatMessage, type SessionStatus } from "./store.js";

export type WireMessage = Omit<ChatMessage, "authorStaffId"> & { authorStaffId?: string | null };

export type ServerFrame =
  | { t: "hello"; sessionId: number; status: SessionStatus | LegacyCustomerStatus; state: SessionStatus; contractVersion: 2; agentName: string | null; agentPhotoUrl?: string | null; sinceSeq: number; serverTime: string }
  | { t: "queue_hello"; serverTime: string }
  | { t: "message"; message: WireMessage }
  | { t: "status"; sessionId: number; status: SessionStatus | LegacyCustomerStatus; state: SessionStatus; contractVersion: 2; agentName: string | null; agentPhotoUrl?: string | null }
  | { t: "queue"; sessionId: number; status: SessionStatus; updatedAt: string }
  | { t: "pong" }
  | { t: "error"; code: string; message: string };

export interface ChatSocket {
  id: string;
  kind: "customer" | "staff";
  sessionId: number;
  lastSeq: number;
  send: (frame: ServerFrame) => void;
  close: (code: number, reason: string) => void;
}

const sockets = new Map<number, Set<ChatSocket>>();
const pumps = new Map<string, Promise<void>>();
let listener: PoolClient | null = null;
let listenerStarting = false;
let reconnectDelayMs = 1_000;
const MAX_RECONNECT_DELAY_MS = 30_000;
const PAGE_SIZE = 500;

export function socketCount(): number {
  let n = 0;
  for (const set of sockets.values()) n += set.size;
  return n;
}

export function resetHub(): void {
  sockets.clear();
  pumps.clear();
}

export function subscribe(socket: ChatSocket): () => void {
  let set = sockets.get(socket.sessionId);
  if (!set) {
    set = new Set();
    sockets.set(socket.sessionId, set);
  }
  set.add(socket);
  return () => {
    const current = sockets.get(socket.sessionId);
    if (!current) return;
    current.delete(socket);
    if (current.size === 0) sockets.delete(socket.sessionId);
  };
}

function messageFor(socket: ChatSocket, message: ChatMessage): WireMessage {
  if (socket.kind === "staff") return message;
  const { authorStaffId: _privateStaffId, ...customerSafe } = message;
  return customerSafe;
}

async function pump(socket: ChatSocket): Promise<void> {
  try {
    while (true) {
      const pending = await messagesSince(socket.sessionId, socket.lastSeq, PAGE_SIZE);
      for (const message of pending) {
        socket.send({ t: "message", message: messageFor(socket, message) });
        socket.lastSeq = Math.max(socket.lastSeq, message.seq);
      }
      if (pending.length < PAGE_SIZE) return;
    }
  } catch (err: any) {
    console.warn(`[LiveChat] could not deliver to socket ${socket.id}: ${err?.message}`);
  }
}

export async function pumpSocket(socket: ChatSocket): Promise<void> {
  const previous = pumps.get(socket.id) ?? Promise.resolve();
  const current = previous.then(() => pump(socket));
  pumps.set(socket.id, current);
  try {
    await current;
  } finally {
    if (pumps.get(socket.id) === current) pumps.delete(socket.id);
  }
}

async function pumpSession(sessionId: number): Promise<void> {
  const set = sockets.get(sessionId);
  if (!set?.size) return;
  await Promise.all([...set].map((socket) => pumpSocket(socket)));
}

async function broadcastStatus(sessionId: number): Promise<void> {
  const session = await sessionById(sessionId);
  if (!session) return;
  for (const set of sockets.values()) {
    for (const socket of set) {
      if (socket.sessionId === sessionId) {
        const contract = socket.kind === "customer"
          ? customerStateContract(session.status)
          : { status: session.status, state: session.status, contractVersion: 2 as const };
        socket.send({
          t: "status",
          sessionId,
          ...contract,
          agentName: session.agentName,
          agentPhotoUrl: session.agentPhotoUrl ?? null,
        });
      }
      // Staff sockets also form the existing authenticated admin realtime audience. Queue events
      // contain only persisted workflow metadata; the queue/detail REST reads remain the fallback.
      if (socket.kind === "staff") {
        socket.send({ t: "queue", sessionId, status: session.status, updatedAt: session.updatedAt });
      }
    }
  }
}

export async function publishStatus(sessionId: number): Promise<void> {
  try {
    await pool.query(`SELECT pg_notify($1, $2)`, [
      CHAT_NOTIFY_CHANNEL,
      JSON.stringify({ sessionId, status: true, queue: true }),
    ]);
  } catch (err: any) {
    console.warn(`[LiveChat] could not announce status for session ${sessionId}: ${err?.message}`);
    void broadcastStatus(sessionId);
  }
}

function onNotification(payload: string | undefined): void {
  if (!payload) return;
  let parsed: { sessionId?: number; seq?: number; status?: boolean };
  try {
    parsed = JSON.parse(payload);
  } catch {
    return;
  }
  if (typeof parsed.sessionId !== "number") return;
  if (parsed.status) {
    void broadcastStatus(parsed.sessionId);
    return;
  }
  void pumpSession(parsed.sessionId);
}

export async function startChatListener(): Promise<void> {
  if (listener || listenerStarting) return;
  listenerStarting = true;
  try {
    const client = await pool.connect();
    client.on("notification", (msg) => onNotification(msg.payload));
    client.on("error", (err) => {
      console.warn(`[LiveChat] notification connection failed: ${err?.message}`);
      dropListenerAndRetry();
    });
    await client.query(`LISTEN ${CHAT_NOTIFY_CHANNEL}`);
    listener = client;
    listenerStarting = false;
    reconnectDelayMs = 1_000;
    console.log(`[LiveChat] listening on ${CHAT_NOTIFY_CHANNEL}`);
    for (const set of sockets.values()) for (const socket of set) void pumpSocket(socket);
  } catch (err: any) {
    listenerStarting = false;
    console.warn(`[LiveChat] could not start the notification listener: ${err?.message}`);
    scheduleReconnect();
  }
}

function dropListenerAndRetry(): void {
  const dying = listener;
  listener = null;
  try { dying?.release(true); } catch {}
  scheduleReconnect();
}

function scheduleReconnect(): void {
  const delay = reconnectDelayMs;
  reconnectDelayMs = Math.min(reconnectDelayMs * 2, MAX_RECONNECT_DELAY_MS);
  setTimeout(() => void startChatListener(), delay).unref?.();
}

export async function stopChatListener(): Promise<void> {
  const dying = listener;
  listener = null;
  if (!dying) return;
  try { await dying.query(`UNLISTEN ${CHAT_NOTIFY_CHANNEL}`); } catch {}
  try { dying.release(); } catch {}
}
