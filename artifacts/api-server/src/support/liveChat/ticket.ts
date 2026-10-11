import crypto from "crypto";

export type TicketKind = "customer" | "staff" | "staff_queue";

const PURPOSE = "live-chat-socket";

const MIN_SECRET_LENGTH = 16;

export const TICKET_TTL_MS = 30_000;

export interface TicketClaims {
  kind: TicketKind;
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

export function mintQueueTicket(subject: string, now = Date.now()): string | null {
  return mintTicket("staff_queue", subject, 0, now);
}

export function consumeTicket(ticket: string | undefined, now = Date.now()): TicketClaims | null {
  const secret = getSecret();
  if (!secret || !ticket) return null;

  const parts = ticket.split(".");
  if (parts.length !== 7) return null;
  const [purpose, kind, subjectB64, sessionIdStr, expiryStr, nonce, providedSig] = parts as [
    string, string, string, string, string, string, string,
  ];
  if (purpose !== PURPOSE) return null;
  if (kind !== "customer" && kind !== "staff" && kind !== "staff_queue") return null;

  const expected = sign(
    [purpose, kind, subjectB64, sessionIdStr, expiryStr, nonce].join("."),
    secret,
  );
  const a = Buffer.from(providedSig, "utf8");
  const b = Buffer.from(expected, "utf8");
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

export function resetSpentTickets(): void {
  spent.clear();
}
