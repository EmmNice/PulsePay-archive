/**
 * The WebSocket endpoint for a live support conversation.
 *
 * ## What this does and, more importantly, what it does not
 *
 * It DELIVERS. A client connects, says how much of the conversation it already has, and is sent the
 * rest as it happens. It accepts exactly two frames from a client — a keepalive ping and a resume
 * request — and **no message can be sent over this socket.** Sending is a normal authenticated POST.
 *
 * That is not an oversight. The previous live chat on this server was deleted because it "accepted
 * connections and relayed messages between users and admins" with nothing checked per message, and
 * the replacement was chosen for being "authenticated per request" with "an auditable trail". Keeping
 * writes on HTTP means every message a customer or an agent sends is still authorised, rate-limited,
 * idempotent and audited by the same code that would handle it if this socket did not exist. The
 * socket can go down and the conversation still works, just without the immediacy.
 *
 * ## Recovery
 *
 * A connection carries a cursor rather than a subscription. `sinceSeq` on connect and on resume is
 * read against the database, so a client that was offline for a minute, or connected to an instance
 * that has since been redeployed, receives precisely what it missed in the order it happened. There
 * is no in-memory backlog to lose.
 */
import type { IncomingMessage, Server } from "http";
import type { Duplex } from "stream";

import { WebSocketServer, type WebSocket } from "ws";

import { getStaffAccountById, staffConsoleAccess } from "../../staff/staffAccounts.js";
import { pumpSocket, startChatListener, subscribe, type ChatSocket, type ServerFrame } from "./hub.js";
import { sessionById } from "./store.js";
import { consumeTicket } from "./ticket.js";

/** The one path this server answers on. */
export const LIVE_CHAT_SOCKET_PATH = "/api/support/chat/socket";

/**
 * How often the server pings, and how long a silent client is given.
 *
 * A support chat sits idle for minutes at a time, and something between the client and here —
 * a mobile network, a proxy — will drop an idle TCP connection without telling either end. The ping
 * keeps it warm and, when it is already gone, is how we find out rather than holding a dead socket
 * and believing the customer is connected.
 */
const HEARTBEAT_MS = 25_000;

function reject(socket: Duplex, status: number, reason: string): void {
  socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

/**
 * Authorise a handshake.
 *
 * The ticket already proves who this is — it was minted on a request that carried real credentials.
 * What is re-checked here is whether they may see THIS conversation, now: a customer may only open
 * their own, and a staff account must still be allowed into the console, so that suspending somebody
 * closes the door on a chat they were about to join rather than only on the next page load.
 */
async function authorise(
  ticket: string | undefined,
): Promise<{ sessionId: number; kind: "customer" | "staff"; subject: string } | null> {
  const claims = consumeTicket(ticket);
  if (!claims) return null;

  const session = await sessionById(claims.sessionId);
  if (!session) return null;

  if (claims.kind === "customer") {
    if (session.userId !== claims.subject) return null;
    return { sessionId: session.id, kind: "customer", subject: claims.subject };
  }

  const account = await getStaffAccountById(claims.subject);
  if (!staffConsoleAccess(account).ok) return null;
  return { sessionId: session.id, kind: "staff", subject: claims.subject };
}

let attached = false;

export function attachLiveChatSockets(httpServer: Server): void {
  // Idempotent: registering two upgrade handlers would answer one handshake twice.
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

    /*
     * Only this path. Anything else is refused rather than left hanging — an unanswered upgrade
     * leaks the socket until a timeout somewhere else closes it.
     *
     * If a second WebSocket endpoint is ever added to this server, it must share this handler: the
     * `upgrade` event has no routing, so two independent handlers would each try to answer every
     * handshake.
     */
    if (url.pathname !== LIVE_CHAT_SOCKET_PATH) {
      reject(socket, 404, "Not Found");
      return;
    }

    void authorise(url.searchParams.get("ticket") ?? undefined)
      .then((authorised) => {
        if (!authorised) {
          // No detail: a handshake is not a place to help somebody find out how close they got.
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

  // The listener is what makes a message written on another instance arrive here.
  void startChatListener();

  console.log(`[LiveChat] socket endpoint ready at ${LIVE_CHAT_SOCKET_PATH}`);
}

let nextSocketId = 1;

async function onConnection(
  ws: WebSocket,
  authorised: { sessionId: number; kind: "customer" | "staff"; subject: string },
  sinceSeq: number,
): Promise<void> {
  const session = await sessionById(authorised.sessionId);
  if (!session) {
    ws.close(1008, "unknown session");
    return;
  }

  const send = (frame: ServerFrame) => {
    // readyState is checked because a frame can be queued for a socket that closed a moment ago.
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
    sessionId: authorised.sessionId,
    lastSeq: sinceSeq,
    send,
    close: (code, reason) => ws.close(code, reason),
  };

  const unsubscribe = subscribe(chatSocket);

  send({
    t: "hello",
    sessionId: session.id,
    status: session.status,
    sinceSeq,
    serverTime: new Date().toISOString(),
  });

  // Whatever happened while they were away, before anything new arrives.
  await pumpSocket(chatSocket);

  /*
   * Liveness. `alive` is set by the pong; a socket that misses one whole interval is assumed gone and
   * terminated, which releases the subscription. Without this, a phone that went into a tunnel stays
   * registered as a live watcher for as long as the process runs.
   */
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
      // An application-level ping too, because a browser cannot send a protocol ping itself.
      alive = true;
      send({ t: "pong" });
      return;
    }

    if (frame.t === "resume") {
      const from = Number(frame.sinceSeq);
      if (Number.isFinite(from) && from >= 0) {
        chatSocket.lastSeq = from;
        void pumpSocket(chatSocket);
      }
      return;
    }

    /*
     * Anything else is ignored, including anything that looks like a message to send. See the header:
     * writes do not happen here. Answering with an error would invite a client to try harder.
     */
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
