/**
 * A short-lived ticket that authenticates ONE WebSocket connection.
 *
 * ## Why a ticket instead of the normal credentials
 *
 * Neither client can present its usual credentials on a WebSocket handshake. The browser
 * `WebSocket` constructor cannot set headers at all, and the admin console is on a different origin
 * from the API — Safari blocks third-party cookies outright, which is exactly why the console already
 * carries an `X-Staff-Token` header instead of relying on a cookie. React Native's `WebSocket` *can*
 * set headers, but building the transport so that only one of the two clients can authenticate would
 * be a trap for whoever wires up the web side later.
 *
 * So the client asks for a ticket over an ordinary authenticated request — where its cookie, bearer
 * token or staff token works normally — and spends the ticket on the handshake. Nothing long-lived
 * ever goes in a URL.
 *
 * ## What a ticket can do, and why that is a small blast radius
 *
 * It opens a READ stream on one named session, for thirty seconds. It cannot send a message: sending
 * is a normal authenticated POST, re-checked per request. That split is deliberate — the previous
 * live chat was deleted precisely because it "accepted connections and relayed messages" with no
 * per-request authentication, and this design cannot regress to that even if the socket layer is
 * later given more responsibility.
 *
 * Single use is enforced per instance, in memory. A ticket replayed within its thirty seconds against
 * a DIFFERENT instance would be accepted, which is worth stating plainly rather than implying a
 * guarantee that is not there: the mitigation is the thirty-second window, that the ticket names one
 * session, that it is bound to the subject it was issued to, and that it grants no write.
 *
 * Fails closed. No adequately strong `SESSION_SECRET`, no ticket — mirroring `admin-token.ts`, so
 * there is one rule about signing secrets on this server rather than two.
 */
import crypto from "crypto";

/** Who a ticket belongs to. Part of the signed payload, so one kind cannot verify as the other. */
export type TicketKind = "customer" | "staff";

const PURPOSE = "live-chat-socket";

/** Matches `admin-token.ts`. A shorter secret is treated as no secret. */
const MIN_SECRET_LENGTH = 16;

/**
 * Thirty seconds.
 *
 * Long enough to survive a slow handshake on a bad mobile connection, short enough that a ticket
 * captured from a log or a proxy is worthless by the time anybody reads it. The client mints a new
 * one on every reconnect, so this never needs to cover the life of a conversation.
 */
export const TICKET_TTL_MS = 30_000;

export interface TicketClaims {
  kind: TicketKind;
  /** The customer's user id, or the staff account id. */
  subject: string;
  sessionId: number;
  expiresAt: number;
}

function getSecret(): string | null {
  const s = process.env.SESSION_SECRET ?? "";
  return s.length >= MIN_SECRET_LENGTH ? s : null;
}

function sign(payload: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(payload).digest("base64url");
}

/** Spent tickets, so one cannot be used twice on this instance. Pruned as it is read. */
const spent = new Map<string, number>();

function markSpent(nonce: string, expiresAt: number): void {
  const now = Date.now();
  for (const [key, exp] of spent) if (exp <= now) spent.delete(key);
  spent.set(nonce, expiresAt);
}

export function mintTicket(
  kind: TicketKind,
  subject: string,
  sessionId: number,
  now = Date.now(),
): string | null {
  const secret = getSecret();
  if (!secret || !subject || !Number.isInteger(sessionId)) return null;

  const expiresAt = now + TICKET_TTL_MS;
  const nonce = crypto.randomBytes(12).toString("base64url");
  const payload = [
    PURPOSE,
    kind,
    Buffer.from(subject, "utf8").toString("base64url"),
    String(sessionId),
    String(expiresAt),
    nonce,
  ].join(".");
  return `${payload}.${sign(payload, secret)}`;
}

/**
 * Verify and SPEND a ticket.
 *
 * Returns null for anything wrong — bad signature, wrong purpose, expired, already used. The caller
 * closes the socket without saying which, because a handshake is not a place to help somebody work
 * out how close they got.
 */
export function consumeTicket(ticket: string | undefined, now = Date.now()): TicketClaims | null {
  const secret = getSecret();
  if (!secret || !ticket) return null;

  const parts = ticket.split(".");
  if (parts.length !== 7) return null;
  const [purpose, kind, subjectB64, sessionIdStr, expiryStr, nonce, providedSig] = parts as [
    string, string, string, string, string, string, string,
  ];
  if (purpose !== PURPOSE) return null;
  if (kind !== "customer" && kind !== "staff") return null;

  const expected = sign(
    [purpose, kind, subjectB64, sessionIdStr, expiryStr, nonce].join("."),
    secret,
  );
  const a = Buffer.from(providedSig, "utf8");
  const b = Buffer.from(expected, "utf8");
  // Length check first: timingSafeEqual throws on a mismatch rather than returning false.
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  const expiresAt = Number.parseInt(expiryStr, 10);
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return null;

  if (spent.has(nonce)) return null;
  markSpent(nonce, expiresAt);

  const sessionId = Number.parseInt(sessionIdStr, 10);
  if (!Number.isInteger(sessionId)) return null;

  let subject: string;
  try {
    subject = Buffer.from(subjectB64, "base64url").toString("utf8");
  } catch {
    return null;
  }
  if (!subject) return null;

  return { kind, subject, sessionId, expiresAt };
}

/** For tests, so a spent nonce in one case cannot fail another. */
export function resetSpentTickets(): void {
  spent.clear();
}
