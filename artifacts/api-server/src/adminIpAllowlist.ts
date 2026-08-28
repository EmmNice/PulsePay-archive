/**
 * Network-level admission control for the admin console.
 *
 * ── Why this exists ─────────────────────────────────────────────────────────────
 *
 * Everything else guarding /api/admin — the password, the second factor, the session
 * binding, the roles — answers "is this the right person?". None of them answer "should
 * this request have been able to reach us at all?". Today the admin API is reachable
 * from any address on the internet, so a stolen password plus a stolen OTP is a
 * complete compromise from anywhere. This narrows the set of places from which that
 * attempt can even be made.
 *
 * ── Why it is off unless configured ─────────────────────────────────────────────
 *
 * The allowlist is a deployment fact — corporate egress addresses, or the exit range of
 * a ZTNA gateway — that cannot be committed to a repository and is wrong in every other
 * environment. Shipping it enabled with a guessed default would lock the operator out
 * of their own console on the next deploy, so it is enabled explicitly:
 *
 *   ADMIN_IP_ALLOWLIST_ENABLED=true
 *   ADMIN_ALLOWED_IPS=203.0.113.7,198.51.100.0/24,2001:db8::/32
 *
 * ── Why it fails closed ─────────────────────────────────────────────────────────
 *
 * Enabled with an empty list is a 503, not a silent no-op. A control that switches
 * itself off when misconfigured is worse than one switched off deliberately: the
 * operator believes the console is IP-restricted when it is open to everyone, and the
 * only evidence is a warning line nobody reads. The same reasoning was applied to the
 * webhook allowlist in security.ts.
 *
 * ── Why CIDR and not a list of addresses ────────────────────────────────────────
 *
 * Real egress is a range. An office NATs through a /29, a ZTNA gateway publishes a /24,
 * and a control that demands every address be enumerated by hand gets abandoned the
 * first time it blocks a legitimate admin — which makes the strictness self-defeating.
 *
 * ── What this is NOT ────────────────────────────────────────────────────────────
 *
 * This is application-layer filtering. It stops requests after TLS termination, which
 * means the admin API is still listening on the public internet and still reachable by
 * anything that can spoof its way past the proxy's own IP resolution. The requirement
 * to "block public internet exposure completely" is met at the infrastructure layer —
 * a WAF rule, a security group, or a private-only load balancer with ZTNA in front —
 * and this middleware is the in-application backstop for when that is misconfigured,
 * not a replacement for it.
 */

import type { Request, Response, NextFunction } from "express";

export type AllowlistEntry =
  | { kind: "exact"; value: string }
  | { kind: "cidr"; base: bigint; bits: number; family: 4 | 6; text: string };

/**
 * Strip the IPv4-mapped IPv6 prefix.
 *
 * Node reports an IPv4 client as `::ffff:203.0.113.7` when the listening socket is
 * dual-stack, so an allowlist written the obvious way — plain dotted quads — would
 * match nothing at all on exactly the deployments that need it most.
 */
export function normaliseIp(raw: string | undefined | null): string {
  const ip = (raw ?? "").trim();
  if (!ip) return "";
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  return (mapped ? mapped[1] : ip).toLowerCase();
}

function ipv4ToBigInt(ip: string): bigint | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let out = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    out = (out << 8n) | BigInt(n);
  }
  return out;
}

function ipv6ToBigInt(ip: string): bigint | null {
  // An embedded IPv4 tail (`::ffff:1.2.3.4`, `64:ff9b::1.2.3.4`) is rewritten to two
  // hextets first, so the rest of this function only has to handle hex groups.
  let text = ip;
  const tail = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (tail) {
    const v4 = ipv4ToBigInt(tail[1]);
    if (v4 === null) return null;
    const high = (v4 >> 16n) & 0xffffn;
    const low = v4 & 0xffffn;
    text = text.slice(0, tail.index) + high.toString(16) + ":" + low.toString(16);
  }

  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 ? (halves[1] ? halves[1].split(":") : []) : null;
  const groups =
    rest === null
      ? head
      : [...head, ...Array(8 - head.length - rest.length).fill("0"), ...rest];
  if (groups.length !== 8 || (rest === null && halves[0] === "")) return null;

  let out = 0n;
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    out = (out << 16n) | BigInt(parseInt(group, 16));
  }
  return out;
}

function toBigInt(ip: string): { value: bigint; family: 4 | 6 } | null {
  if (ip.includes(":")) {
    const v6 = ipv6ToBigInt(ip);
    return v6 === null ? null : { value: v6, family: 6 };
  }
  const v4 = ipv4ToBigInt(ip);
  return v4 === null ? null : { value: v4, family: 4 };
}

/**
 * Parse `ADMIN_ALLOWED_IPS` into matchable entries.
 *
 * Unparseable entries are dropped rather than throwing: one typo in a comma-separated
 * environment variable must not take the API down at boot. It also must not silently
 * widen the allowlist, and it cannot — a dropped entry matches nothing, so the failure
 * mode is a locked-out admin, which is noticed immediately and safely.
 */
export function parseAllowlist(raw: string | undefined): { entries: AllowlistEntry[]; invalid: string[] } {
  const entries: AllowlistEntry[] = [];
  const invalid: string[] = [];

  for (const token of (raw ?? "").split(",").map((t) => t.trim()).filter(Boolean)) {
    if (!token.includes("/")) {
      const ip = normaliseIp(token);
      if (toBigInt(ip)) entries.push({ kind: "exact", value: ip });
      else invalid.push(token);
      continue;
    }
    const [addr, bitsText] = token.split("/");
    const parsed = toBigInt(normaliseIp(addr));
    const bits = Number(bitsText);
    const width = parsed?.family === 6 ? 128 : 32;
    if (!parsed || !/^\d{1,3}$/.test(bitsText ?? "") || !Number.isInteger(bits) || bits < 0 || bits > width) {
      invalid.push(token);
      continue;
    }
    const hostBits = BigInt(width - bits);
    // Normalise to the network address so 203.0.113.5/24 behaves as 203.0.113.0/24
    // rather than never matching.
    const base = (parsed.value >> hostBits) << hostBits;
    entries.push({ kind: "cidr", base, bits, family: parsed.family, text: token });
  }

  return { entries, invalid };
}

/** Does this client address fall inside the allowlist? */
export function ipAllowed(clientIp: string, entries: AllowlistEntry[]): boolean {
  const ip = normaliseIp(clientIp);
  if (!ip) return false;
  const parsed = toBigInt(ip);
  if (!parsed) return false;

  for (const entry of entries) {
    if (entry.kind === "exact") {
      if (entry.value === ip) return true;
      continue;
    }
    if (entry.family !== parsed.family) continue;
    const hostBits = BigInt((entry.family === 6 ? 128 : 32) - entry.bits);
    if (((parsed.value >> hostBits) << hostBits) === entry.base) return true;
  }
  return false;
}

export interface AdminIpAllowlistOptions {
  /** Records the refusal. Injected so this module needs no telemetry import. */
  onRefused?: (details: { ip: string; path: string }) => void;
}

/**
 * Express middleware. Reads its configuration per request so a rotation of the
 * environment does not require a restart, and so tests can vary it.
 */
export function adminIpAllowlist(options: AdminIpAllowlistOptions = {}) {
  return function adminIpAllowlistMiddleware(req: Request, res: Response, next: NextFunction): void {
    if (process.env.ADMIN_IP_ALLOWLIST_ENABLED !== "true") return next();

    const { entries, invalid } = parseAllowlist(process.env.ADMIN_ALLOWED_IPS);
    if (invalid.length > 0) {
      console.error(
        `[AdminAllowlist] Ignoring unparseable ADMIN_ALLOWED_IPS entries: ${invalid.join(", ")}`,
      );
    }
    if (entries.length === 0) {
      console.error(
        "[AdminAllowlist] ADMIN_IP_ALLOWLIST_ENABLED=true but no usable entry in " +
          "ADMIN_ALLOWED_IPS — refusing admin traffic rather than pretending the " +
          "allowlist is active. Set ADMIN_ALLOWED_IPS, or unset ADMIN_IP_ALLOWLIST_ENABLED.",
      );
      res.status(503).json({ message: "Service unavailable" });
      return;
    }

    /*
     * `req.ip`, never the left-most X-Forwarded-For entry. The proxy APPENDS to that
     * header, so its first element is whatever the caller sent — using it would let any
     * client name an allowlisted office address and walk straight through. `req.ip`
     * counts back from the right using the `trust proxy` depth set in app.ts.
     */
    const clientIp = normaliseIp(req.ip);
    if (ipAllowed(clientIp, entries)) return next();

    options.onRefused?.({ ip: clientIp || "unknown", path: req.originalUrl || req.path });
    /*
     * 404, matching the admin gate. A 403 here would confirm to an unrecognised
     * network that this host serves an admin API and that the only thing between them
     * and it is an address check — which is precisely the map an attacker is drawing.
     */
    res.status(404).json({ message: "Not found" });
  };
}
