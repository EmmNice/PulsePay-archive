import crypto from "node:crypto";
import { emailConfig } from "./config.js";

const PREFIX = "b1";

function signingKey(): string {
  const key = process.env.EMAIL_UNSUBSCRIBE_SECRET || process.env.SESSION_SECRET;
  if (!key) {
    throw new Error(
      "broadcastUnsubscribeToken: no EMAIL_UNSUBSCRIBE_SECRET or SESSION_SECRET is set, so an " +
        "unsubscribe token cannot be signed. Refusing to mint a forgeable one.",
    );
  }
  return key;
}

function sign(payload: string): string {
  return crypto
    .createHmac("sha256", signingKey())
    .update(payload)
    .digest("base64url")
    .slice(0, 22);
}

export function broadcastUnsubscribeToken(userId: string): string {
  const encoded = Buffer.from(userId, "utf8").toString("base64url");
  return `${PREFIX}.${encoded}.${sign(`${PREFIX}.${encoded}`)}`;
}

export function resolveBroadcastUnsubscribeToken(token: string): string | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== PREFIX) return null;
  const [, encoded, provided] = parts as [string, string, string];

  let expected: string;
  try {
    expected = sign(`${PREFIX}.${encoded}`);
  } catch {
    return null;
  }

  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    const userId = Buffer.from(encoded, "base64url").toString("utf8");
    return userId.length > 0 ? userId : null;
  } catch {
    return null;
  }
}

export function broadcastUnsubscribeUrl(userId: string): string | null {
  try {
    const base = emailConfig.appOrigin.replace(/\/+$/, "");
    return `${base}/api/email/unsubscribe/${broadcastUnsubscribeToken(userId)}`;
  } catch {
    return null;
  }
}
