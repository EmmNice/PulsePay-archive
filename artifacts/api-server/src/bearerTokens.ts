import crypto from "crypto";

export const ACCESS_TOKEN_TTL_MS = 15 * 60 * 1000;

export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const TOKEN_BYTES = 32;

const MIN_SECRET_LENGTH = 16;

const ACCESS_TOKEN_PURPOSE = "mobile-access";

const ACCESS_TOKEN_VERSION = "v1";

function getSecret(): string | null {
  const s = process.env.SESSION_SECRET ?? "";
  return s.length >= MIN_SECRET_LENGTH ? s : null;
}

function sign(payload: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(payload).digest("base64url");
}

const b64u = (value: string): string => Buffer.from(value, "utf8").toString("base64url");

function fromB64u(value: string): string | null {
  try {
    const decoded = Buffer.from(value, "base64url").toString("utf8");
    return decoded || null;
  } catch {
    return null;
  }
}

export interface AccessTokenClaims {
  userId: string;
  sessionId: string;
  familyId: string;
}

export interface VerifiedAccessToken extends AccessTokenClaims {
  expiresAt: number;
}

export function issueAccessToken(
  claims: AccessTokenClaims,
  now: number = Date.now(),
): { token: string; expiresAt: number } | null {
  const secret = getSecret();
  if (!secret) return null;
  const { userId, sessionId, familyId } = claims;
  if (!userId || !sessionId || !familyId) return null;

  const expiresAt = now + ACCESS_TOKEN_TTL_MS;
  const payload = [
    ACCESS_TOKEN_VERSION,
    b64u(userId),
    b64u(sessionId),
    b64u(familyId),
    String(expiresAt),
    ACCESS_TOKEN_PURPOSE,
  ].join(".");
  return { token: `${payload}.${sign(payload, secret)}`, expiresAt };
}

export type AccessTokenRejection = "absent" | "malformed" | "bad_signature" | "expired" | "no_secret";

export type AccessTokenVerification =
  | { ok: true; claims: VerifiedAccessToken }
  | { ok: false; reason: AccessTokenRejection };

export function verifyAccessToken(
  token: string | undefined | null,
  now: number = Date.now(),
): AccessTokenVerification {
  const secret = getSecret();
  if (!secret) return { ok: false, reason: "no_secret" };
  if (!token) return { ok: false, reason: "absent" };

  const parts = token.split(".");
  if (parts.length !== 7) return { ok: false, reason: "malformed" };
  const [version, encodedUser, encodedSession, encodedFamily, expiryStr, purpose, providedSig] = parts;

  if (version !== ACCESS_TOKEN_VERSION) return { ok: false, reason: "malformed" };
  if (purpose !== ACCESS_TOKEN_PURPOSE) return { ok: false, reason: "malformed" };
  if (!encodedUser || !encodedSession || !encodedFamily || !expiryStr || !providedSig) {
    return { ok: false, reason: "malformed" };
  }

  const expected = sign(
    [version, encodedUser, encodedSession, encodedFamily, expiryStr, purpose].join("."),
    secret,
  );
  const a = Buffer.from(providedSig, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: "bad_signature" };
  }

  const expiresAt = Number(expiryStr);
  if (!Number.isFinite(expiresAt)) return { ok: false, reason: "malformed" };
  if (now >= expiresAt) return { ok: false, reason: "expired" };

  const userId = fromB64u(encodedUser);
  const sessionId = fromB64u(encodedSession);
  const familyId = fromB64u(encodedFamily);
  if (!userId || !sessionId || !familyId) return { ok: false, reason: "malformed" };

  return { ok: true, claims: { userId, sessionId, familyId, expiresAt } };
}

export function bearerTokenFromHeader(header: unknown): string | null {
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== "string") return null;
  const match = /^Bearer[ ]+(\S+)$/i.exec(raw.trim());
  return match?.[1] ?? null;
}

export function generateRefreshToken(): string {
  return crypto.randomBytes(TOKEN_BYTES).toString("base64url");
}

export function generateFamilyId(): string {
  return crypto.randomBytes(16).toString("hex");
}

export function hashRefreshToken(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}
