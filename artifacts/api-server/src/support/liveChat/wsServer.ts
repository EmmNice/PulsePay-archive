import type { IncomingMessage, Server } from "http";
import type { Duplex } from "stream";

import { WebSocketServer, type WebSocket } from "ws";

import { getStaffAccountById, staffConsoleAccess } from "../../staff/staffAccounts.js";
import { normaliseRoles } from "../../staff/staffPermissions.js";
import { customerStateContract } from "./contract.js";
import { pumpSocket, startChatListener, subscribe, type ChatSocket, type ServerFrame } from "./hub.js";
import { sessionById } from "./store.js";
import { consumeTicket } from "./ticket.js";

export const LIVE_CHAT_SOCKET_PATH = "/api/support/chat/socket";

const HEARTBEAT_MS = 25_000;

function reject(socket: Duplex, status: number, reason: string): void {
  socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

export function hasSupportChatAccess(account: { status?: string | null; roles?: unknown } | null | undefined): boolean {
  if (!staffConsoleAccess(account).ok) return false;
  const roles = normaliseRoles(account?.roles);
  return roles.includes("support") || roles.includes("super_admin");
}

async function authorise(
  ticket: string | undefined,
): Promise<{ sessionId: number; kind: "customer" | "staff" | "staff_queue"; subject: string } | null> {
  const claims = await consumeTicket(ticket);
  if (!claims) return null;

  if (claims.kind === "staff_queue") {
    const account = await getStaffAccountById(claims.subject);
    if (!hasSupportChatAccess(account)) return null;
    return { sessionId: 0, kind: "staff_queue", subject: claims.subject };
  }

  const session = await sessionById(claims.sessionId);
  if (!session) return null;
  if (claims.kind === "customer") {
    if (session.userId !== claims.subject) return null;
    return { sessionId: session.id, kind: "customer", subject: claims.subject };
  }

  const account = await getStaffAccountById(claims.subject);
  if (!hasSupportChatAccess(account)) return null;
  return { sessionId: session.id, kind: "staff", subject: claims.subject };
}

let attached = false;

export function attachLiveChatSockets(httpServer: Server): void {
  if (attached) return;
  attached = true;

  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });

  httpServer.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "", `http://${req.headers.host ?? "localhost"}`);
    } catch {
      reject(socket, 400, "Bad Request");
      return;
    }

    if (url.pathname !== LIVE_CHAT_SOCKET_PATH) {
      reject(socket, 404, "Not Found");
      return;
    }

    void authorise(url.searchParams.get("ticket") ?? undefined)
      .then((authorised) => {
        if (!authorised) {
          reject(socket, 401, "Unauthorized");
          return;
        }

        const sinceSeqRaw = Number.parseInt(url.searchParams.get("sinceSeq") ?? "0", 10);
        const sinceSeq = Number.isFinite(sinceSeqRaw) && sinceSeqRaw > 0 ? sinceSeqRaw : 0;

        wss.handleUpgrade(req, socket, head, (ws) => {
          void onConnection(ws, authorised, sinceSeq);
        });
      })
      .catch((err) => {
        console.warn(`[LiveChat] upgrade failed: ${err?.message}`);
        reject(socket, 500, "Internal Server Error");
      });
  });

  void startChatListener();

  console.log(`[LiveChat] socket endpoint ready at ${LIVE_CHAT_SOCKET_PATH}`);
}

let nextSocketId = 1;

async function onConnection(
  ws: WebSocket,
  authorised: { sessionId: number; kind: "customer" | "staff" | "staff_queue"; subject: string },
  sinceSeq: number,
): Promise<void> {
  const queueOnly = authorised.kind === "staff_queue";
  const session = queueOnly ? null : await sessionById(authorised.sessionId);
  if (!queueOnly && !session) {
    ws.close(1008, "unknown session");
    return;
  }

  const send = (frame: ServerFrame) => {
    if (ws.readyState === ws.OPEN) {
      try {
        ws.send(JSON.stringify(frame));
      } catch (err: any) {
        console.warn(`[LiveChat] send failed: ${err?.message}`);
      }
    }
  };

  const chatSocket: ChatSocket = {
    id: `${authorised.kind}-${authorised.subject}-${nextSocketId++}`,
    kind: authorised.kind === "customer" ? "customer" : "staff",
    sessionId: authorised.sessionId,
    lastSeq: sinceSeq,
    send,
    close: (code, reason) => ws.close(code, reason),
  };

  const unsubscribe = subscribe(chatSocket);

  if (queueOnly) {
    send({ t: "queue_hello", serverTime: new Date().toISOString() });
  } else {
    const contract = authorised.kind === "customer"
      ? customerStateContract(session!.status)
      : { status: session!.status, state: session!.status, contractVersion: 2 as const };
    send({
      t: "hello",
      sessionId: session!.id,
      ...contract,
      agentName: session!.agentName,
      agentPhotoUrl: session!.agentPhotoUrl ?? null,
      sinceSeq,
      serverTime: new Date().toISOString(),
    });
    await pumpSocket(chatSocket);
  }

  let alive = true;
  ws.on("pong", () => {
    alive = true;
  });
  const heartbeat = setInterval(() => {
    if (!alive) {
      ws.terminate();
      return;
    }
    alive = false;
    try {
      ws.ping();
    } catch {
      ws.terminate();
    }
  }, HEARTBEAT_MS);

  ws.on("message", (raw) => {
    let frame: { t?: string; sinceSeq?: number };
    try {
      frame = JSON.parse(String(raw));
    } catch {
      return;
    }

    if (frame.t === "ping") {
      alive = true;
      send({ t: "pong" });
      return;
    }

    if (frame.t === "resume" && !queueOnly) {
      const from = Number(frame.sinceSeq);
      if (Number.isFinite(from) && from >= 0) {
        chatSocket.lastSeq = from;
        void pumpSocket(chatSocket);
      }
      return;
    }

  });

  const cleanup = () => {
    clearInterval(heartbeat);
    unsubscribe();
  };
  ws.on("close", cleanup);
  ws.on("error", (err) => {
    console.warn(`[LiveChat] socket ${chatSocket.id} errored: ${err?.message}`);
    cleanup();
  });
}
