import crypto from "crypto";

import { pool } from "../../db.js";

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

export function mintTicket(kind: TicketKind, subject: string, sessionId: number, now = Date.now()): string | null {
  const secret = getSecret();
  if (!secret || !subject || !Number.isInteger(sessionId)) return null;
  const expiresAt = now + TICKET_TTL_MS;
  const nonce = crypto.randomBytes(12).toString("base64url");
  const payload = [PURPOSE, kind, Buffer.from(subject, "utf8").toString("base64url"), String(sessionId), String(expiresAt), nonce].join(".");
  return `${payload}.${sign(payload, secret)}`;
}

export function mintQueueTicket(subject: string, now = Date.now()): string | null {
  return mintTicket("staff_queue", subject, 0, now);
}

/** Signature verification is local; single-use consumption is an atomic shared database insert. */
export async function consumeTicket(ticket: string | undefined, now = Date.now()): Promise<TicketClaims | null> {
  const secret = getSecret();
  if (!secret || !ticket) return null;
  const parts = ticket.split(".");
  if (parts.length !== 7) return null;
  const [purpose, kind, subjectB64, sessionIdStr, expiryStr, nonce, providedSig] = parts;
  if (purpose !== PURPOSE || !["customer", "staff", "staff_queue"].includes(kind)) return null;
  const expected = sign([purpose, kind, subjectB64, sessionIdStr, expiryStr, nonce].join("."), secret);
  const a = Buffer.from(providedSig, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const expiresAt = Number.parseInt(expiryStr, 10);
  const sessionId = Number.parseInt(sessionIdStr, 10);
  if (!Number.isFinite(expiresAt) || expiresAt <= now || !Number.isInteger(sessionId)) return null;
  let subject: string;
  try { subject = Buffer.from(subjectB64, "base64url").toString("utf8"); } catch { return null; }
  if (!subject) return null;

  const consumed = await pool.query(
    `INSERT INTO support_socket_nonces (nonce, purpose, expires_at)
     VALUES ($1,$2,$3) ON CONFLICT (nonce) DO NOTHING RETURNING nonce`,
    [nonce, `${PURPOSE}:${kind}`, new Date(expiresAt)],
  );
  if (!consumed.rows[0]) return null;
  // Bounded opportunistic cleanup; correctness comes from the primary key, not cleanup timing.
  void pool.query(`DELETE FROM support_socket_nonces WHERE expires_at <= now()`).catch(() => {});
  return { kind: kind as TicketKind, subject, sessionId, expiresAt };
}

export async function resetSpentTickets(): Promise<void> {
  await pool.query(`DELETE FROM support_socket_nonces`);
}
