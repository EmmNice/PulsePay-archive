/**
 * Getting a message to everyone who is watching a conversation — including the ones connected to a
 * different instance of this server.
 *
 * ## Why an in-process registry is not enough
 *
 * Railway runs rolling deploys, so there are routinely two or more instances alive at once. A
 * customer's socket lands on instance A and the agent's on instance B; an agent's reply written on B
 * would reach nobody on A. Every committed message therefore announces itself through Postgres
 * `NOTIFY` (emitted inside the writing transaction — see `store.appendMessage`), and every instance
 * LISTENs and pushes to whichever sockets it happens to be holding.
 *
 * ## The payload carries no content
 *
 * A notification is a nudge: `{ sessionId, seq }`. Each instance then reads the rows itself, from
 * `seq > whatever that socket has already been sent`. Two things fall out of that. Content can never
 * be rendered from an announcement that was rolled back, and a socket that missed an announcement
 * entirely still catches up on the next one, because the cursor is per socket rather than per event.
 *
 * ## The listener is expected to die
 *
 * A `LISTEN` connection is long-lived, and long-lived connections get dropped — by a database
 * restart, a failover, an idle proxy. It reconnects with backoff, and on every reconnect every local
 * socket is resynced from the database, because messages committed during the gap were announced to
 * nobody. That resync is the difference between "usually realtime" and "does not lose messages".
 */
import type { PoolClient } from "pg";

import { pool } from "../../db.js";
import { CHAT_NOTIFY_CHANNEL, messagesSince, sessionById, type ChatMessage } from "./store.js";

/** A frame sent to a client. Discriminated by `t` so a client can switch without guessing. */
export type ServerFrame =
  | { t: "hello"; sessionId: number; status: string; sinceSeq: number; serverTime: string }
  | { t: "message"; message: ChatMessage }
  | { t: "status"; sessionId: number; status: string; agentName: string | null }
  | { t: "pong" }
  | { t: "error"; code: string; message: string };

export interface ChatSocket {
  /** Unique per connection, so a reconnect never collides with the socket it replaces. */
  id: string;
  sessionId: number;
  /** Highest `seq` this socket has been sent. The resume cursor, per connection. */
  lastSeq: number;
  send: (frame: ServerFrame) => void;
  close: (code: number, reason: string) => void;
}

const sockets = new Map<number, Set<ChatSocket>>();

let listener: PoolClient | null = null;
let listenerStarting = false;
let reconnectDelayMs = 1_000;
const MAX_RECONNECT_DELAY_MS = 30_000;

export function socketCount(): number {
  let n = 0;
  for (const set of sockets.values()) n += set.size;
  return n;
}

/** Exported for tests, so registry state cannot leak between them. */
export function resetHub(): void {
  sockets.clear();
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

/**
 * Send one socket everything it has not been sent yet.
 *
 * The only path by which a message reaches a client, used identically for the initial load, a live
 * announcement and a post-reconnect resync — so there is one ordering rule and one cursor, not three
 * implementations that agree until they do not.
 */
export async function pumpSocket(socket: ChatSocket): Promise<void> {
  try {
    const pending = await messagesSince(socket.sessionId, socket.lastSeq);
    for (const message of pending) {
      socket.send({ t: "message", message });
      // Advanced per message: if the connection breaks mid-flush, the next pump resumes from here.
      socket.lastSeq = Math.max(socket.lastSeq, message.seq);
    }
  } catch (err: any) {
    console.warn(`[LiveChat] could not deliver to socket ${socket.id}: ${err?.message}`);
  }
}

async function pumpSession(sessionId: number): Promise<void> {
  const set = sockets.get(sessionId);
  if (!set || set.size === 0) return;
  await Promise.all([...set].map((socket) => pumpSocket(socket)));
}

async function broadcastStatus(sessionId: number): Promise<void> {
  const set = sockets.get(sessionId);
  if (!set || set.size === 0) return;
  const session = await sessionById(sessionId);
  if (!session) return;
  for (const socket of set) {
    socket.send({
      t: "status",
      sessionId,
      status: session.status,
      // Never the individual's name — see `mapMessage`.
      agentName: session.agentName ? "PulsePay Support" : null,
    });
  }
}

/**
 * Announce a status change: a takeover, a close.
 *
 * Not inside a transaction like a message, because the UPDATE that changed the status has already
 * committed by the time this is called. A status frame carries no content of its own, so a stale one
 * is corrected by the next read rather than showing the customer something untrue.
 */
export async function publishStatus(sessionId: number): Promise<void> {
  try {
    await pool.query(`SELECT pg_notify($1, $2)`, [
      CHAT_NOTIFY_CHANNEL,
      JSON.stringify({ sessionId, status: true }),
    ]);
  } catch (err: any) {
    console.warn(`[LiveChat] could not announce status for session ${sessionId}: ${err?.message}`);
    // Local sockets still get told, so a NOTIFY failure degrades to "this instance only".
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

/**
 * Start listening, and keep listening.
 *
 * Safe to call more than once — a second call while a listener is healthy does nothing, which means
 * boot order does not have to be reasoned about.
 */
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

    /*
     * Resync every socket now. Anything committed while there was no listener was announced to an
     * empty room, and this is the only thing that recovers it.
     */
    for (const set of sockets.values()) {
      for (const socket of set) void pumpSocket(socket);
    }
  } catch (err: any) {
    listenerStarting = false;
    console.warn(`[LiveChat] could not start the notification listener: ${err?.message}`);
    scheduleReconnect();
  }
}

function dropListenerAndRetry(): void {
  const dying = listener;
  listener = null;
  try {
    dying?.release(true);
  } catch {
    /* releasing a broken client is best-effort */
  }
  scheduleReconnect();
}

function scheduleReconnect(): void {
  const delay = reconnectDelayMs;
  reconnectDelayMs = Math.min(reconnectDelayMs * 2, MAX_RECONNECT_DELAY_MS);
  setTimeout(() => void startChatListener(), delay).unref?.();
}

/** For shutdown and tests. */
export async function stopChatListener(): Promise<void> {
  const dying = listener;
  listener = null;
  if (!dying) return;
  try {
    await dying.query(`UNLISTEN ${CHAT_NOTIFY_CHANNEL}`);
  } catch {
    /* going away anyway */
  }
  try {
    dying.release();
  } catch {
    /* already gone */
  }
}
