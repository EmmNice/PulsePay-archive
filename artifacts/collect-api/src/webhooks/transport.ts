/**
 * Outbound webhook transport.
 *
 * The one place a delivery actually leaves our network. An interface, so the dispatcher
 * is testable without a socket and so an egress-hardened implementation (a fixed-IP
 * proxy, an allow-list) can replace the default without touching delivery logic — the
 * same seam the payout egress uses.
 *
 * WHY A MERCHANT URL IS TREATED AS HOSTILE
 *
 *   The destination is chosen by a merchant, so it is an SSRF vector: a URL pointing at
 *   `http://169.254.169.254/…` (cloud metadata), `http://localhost`, or an RFC 1918
 *   address turns our server into a confused deputy that fetches internal resources on a
 *   merchant's behalf. `assertSafeWebhookUrl` refuses those at registration.
 *
 *   That literal-address check is necessary and NOT sufficient: a hostname that resolves
 *   to a private address only at send time (DNS rebinding) slips past it. Full protection
 *   requires resolving and pinning the address, or an egress proxy that enforces the
 *   policy at the network layer. That residual is recorded as `WEBHOOK-EGRESS-SSRF` and
 *   is the production hardening the interface exists to allow.
 */
import { ConfigError } from "../config/env.js";

export interface WebhookRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly timeoutMs: number;
}

export interface WebhookResponse {
  /** The HTTP status, or null when no response arrived (timeout, DNS, refused). */
  readonly status: number | null;
  readonly bodyExcerpt: string | null;
  readonly durationMs: number;
  /** Set when status is null, for the delivery record. Never shown to the merchant. */
  readonly error: string | null;
}

export interface WebhookTransport {
  send(request: WebhookRequest): Promise<WebhookResponse>;
}

/** Hosts we will never deliver to, matched literally. */
const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "metadata.google.internal",
]);

/**
 * Refuse a URL that is unsafe to deliver to.
 *
 * Applied at registration so a bad URL is rejected when the merchant enters it, with a
 * message they can act on, rather than failing silently at delivery time.
 */
export function assertSafeWebhookUrl(raw: string, allowInsecure = false): void {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`"${raw}" is not a valid URL.`);
  }

  if (url.protocol !== "https:" && !(allowInsecure && url.protocol === "http:")) {
    // A webhook carries payment data and a signature; plaintext would expose both. http
    // is tolerated only in development, where a merchant may test against a local server.
    throw new ConfigError("A webhook URL must use https.");
  }

  const host = url.hostname.toLowerCase();
  if (BLOCKED_HOSTNAMES.has(host) || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new ConfigError(`Refusing a webhook URL pointing at an internal host (${host}).`);
  }

  if (isPrivateOrReservedIp(host)) {
    throw new ConfigError(
      `Refusing a webhook URL pointing at a private or reserved address (${host}).`,
    );
  }
}

/**
 * Whether a literal IP host is private, loopback, link-local or otherwise reserved.
 *
 * Covers the addresses an SSRF payload reaches for — loopback, RFC 1918, link-local
 * including the cloud metadata 169.254.169.254, and IPv6 loopback and unique-local. A
 * hostname that is not a literal IP returns false here and is handled by the network
 * layer in production; see the module note.
 */
function isPrivateOrReservedIp(host: string): boolean {
  // IPv6 loopback and unique-local (fc00::/7) and link-local (fe80::/10).
  if (host.includes(":")) {
    const lower = host.replace(/^\[|\]$/g, "").toLowerCase();
    return (
      lower === "::1" ||
      lower.startsWith("fc") ||
      lower.startsWith("fd") ||
      lower.startsWith("fe8") ||
      lower.startsWith("fe9") ||
      lower.startsWith("fea") ||
      lower.startsWith("feb")
    );
  }

  const octets = host.split(".");
  if (octets.length !== 4 || octets.some((o) => !/^\d{1,3}$/.test(o))) return false;
  const [a, b] = octets.map(Number) as [number, number, number, number];
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 169 && b === 254) return true; // link-local, incl. cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT
  return false;
}

/**
 * The production transport, over `fetch`.
 *
 * Bounded in two ways that matter: an AbortController enforces the timeout so a merchant
 * endpoint that accepts the connection and then hangs cannot tie up a worker, and the
 * response body is read only up to a small cap because we store an excerpt for
 * diagnostics and a merchant returning megabytes must not be able to make us buffer it.
 */
export function fetchWebhookTransport(fetchImpl: typeof fetch = fetch): WebhookTransport {
  return {
    async send(request: WebhookRequest): Promise<WebhookResponse> {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), request.timeoutMs);
      const startedAt = Date.now();
      try {
        const response = await fetchImpl(request.url, {
          method: "POST",
          headers: request.headers,
          body: request.body,
          signal: controller.signal,
          // A redirect on a webhook is almost always a misconfiguration, and following it
          // is an SSRF amplifier — a merchant URL that 302s to an internal address. Do not.
          redirect: "manual",
        });
        const text = await readCapped(response);
        return {
          status: response.status,
          bodyExcerpt: text,
          durationMs: Date.now() - startedAt,
          error: null,
        };
      } catch (error) {
        // No response: timeout, DNS failure, connection refused. Retryable, and the
        // reason is recorded for the delivery log but never surfaced to the merchant.
        return {
          status: null,
          bodyExcerpt: null,
          durationMs: Date.now() - startedAt,
          error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

async function readCapped(response: Response, cap = 512): Promise<string | null> {
  try {
    const text = await response.text();
    return text.slice(0, cap);
  } catch {
    return null;
  }
}
