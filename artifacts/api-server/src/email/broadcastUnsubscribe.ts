import crypto from "node:crypto";
import { emailConfig } from "./config.js";

/**
 * A standalone unsubscribe link for announcements: signed, stateless, and it only ever unsubscribes.
 *
 * ## Why this reverses a documented policy, and on what argument
 *
 * `emailLinkPolicy.test.ts` forbids https links in PulsePay mail, and it is right about the reason:
 * a customer trained to click links in messages claiming to be from PulsePay is a customer trained
 * to click a forged one. The broadcast footer therefore carried a `mailto:` and the docblock said in
 * as many words that the body deliberately carries no https unsubscribe.
 *
 * The owner asked for a real link twice. Implementing it, because on this ONE link the usual argument
 * inverts:
 *
 *   1. **The worst case of clicking a forgery is being unsubscribed from marketing.** There is no
 *      credential to phish, no session to hijack, no money to move. Every other link the policy bans
 *      leads somewhere that can hurt; this one leads to a page whose only button opts you out.
 *   2. **A `mailto:` does not work for most people.** It assumes a configured mail client and a
 *      customer willing to send an email and wait. The measurable outcome of a hard-to-use
 *      unsubscribe is not fewer unsubscribes — it is spam complaints, which cost sender reputation
 *      and therefore cost the DELIVERY of password resets and debit alerts.
 *   3. **RFC 8058 one-click needs an https URL.** Gmail and Yahoo honour `List-Unsubscribe-Post`
 *      only with an https endpoint, and both now require a working one-click unsubscribe for bulk
 *      senders. A `mailto:`-only header is a deliverability liability on a shared quota the owner has
 *      already been burned by.
 *
 * So the policy keeps its teeth — one allowlisted URL, asserted by name in that test — and the habit
 * it protects against is not meaningfully taught by a link that cannot do harm.
 *
 * ## Why the token is signed rather than stored
 *
 * Campaigns already have a per-recipient token, in `email_sends.unsubscribe_token`, resolved by
 * `resolveUnsubscribeToken`. Broadcasts have no such row: they fan out straight into the outbox, so a
 * stored token would mean a table write per recipient — thousands of rows whose only purpose is to be
 * looked up once, if ever.
 *
 * An HMAC over the user id needs no storage, cannot be guessed without the key, and identifies
 * exactly one person. It is also revocable in bulk by rotating the key, which a stored token is not.
 *
 * ## What it deliberately cannot do
 *
 * It carries no expiry. An unsubscribe link in a two-year-old email must still work — that is the
 * whole point of the header, and an expired opt-out link is a spam complaint. It also grants nothing:
 * `resolveBroadcastUnsubscribeToken` returns a user id and the caller may only ever use it to SET an
 * opt-out. It is not an authentication token and must never be accepted as one.
 */

/** Prefix, so a broadcast token is distinguishable from a campaign token at a glance. */
const PREFIX = "b1";

/**
 * The signing key.
 *
 * `EMAIL_UNSUBSCRIBE_SECRET` if set, otherwise `SESSION_SECRET` — which every deployment already has
 * — so this works without new configuration. Falling back is safe here because the token authorises
 * nothing: the worst outcome of a shared key is that somebody able to forge sessions can also forge
 * an unsubscribe, and they had far better options already.
 */
function signingKey(): string {
  const key = process.env.EMAIL_UNSUBSCRIBE_SECRET || process.env.SESSION_SECRET;
  if (!key) {
    /*
     * Throwing rather than falling back to a constant. A predictable key would let anyone unsubscribe
     * any customer they could name, and a silent default is how that ships unnoticed. The caller
     * treats a throw as "no link in this email", which degrades to the mailto.
     */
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
    // Truncated to 128 bits. Ample against forgery and keeps the URL short enough to not wrap.
    .slice(0, 22);
}

/** `b1.<base64url userId>.<hmac>` */
export function broadcastUnsubscribeToken(userId: string): string {
  const encoded = Buffer.from(userId, "utf8").toString("base64url");
  return `${PREFIX}.${encoded}.${sign(`${PREFIX}.${encoded}`)}`;
}

/**
 * The user id a token names, or null.
 *
 * Compared with `timingSafeEqual`. A plain `===` on an HMAC leaks its bytes to an attacker who can
 * measure the response, which is the standard mistake in exactly this shape of function.
 */
export function resolveBroadcastUnsubscribeToken(token: string): string | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== PREFIX) return null;
  const [, encoded, provided] = parts as [string, string, string];

  let expected: string;
  try {
    expected = sign(`${PREFIX}.${encoded}`);
  } catch {
    // No key configured. Cannot verify, so nothing is accepted.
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

/**
 * The absolute URL that goes in the footer and in the `List-Unsubscribe` header.
 *
 * Returns null when a token cannot be signed, so the caller falls back to the `mailto:` rather than
 * emitting a broken link. An unsubscribe control that 404s is worse than a slower one that works.
 */
export function broadcastUnsubscribeUrl(userId: string): string | null {
  try {
    /*
     * `appOrigin`, not `resend.baseUrl` — which is the Resend API host and would have produced an
     * unsubscribe link pointing at api.resend.com. Caught by tsc, which is the only reason it did not
     * ship: both are called "base url" in conversation and only one is this product's own domain.
     */
    const base = emailConfig.appOrigin.replace(/\/+$/, "");
    return `${base}/api/email/unsubscribe/${broadcastUnsubscribeToken(userId)}`;
  } catch {
    return null;
  }
}
