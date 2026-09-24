import type { Request, Response, NextFunction } from "express";

export type AllowlistEntry =
  | { kind: "exact"; value: string }
  | { kind: "cidr"; base: bigint; bits: number; family: 4 | 6; text: string };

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
    const base = (parsed.value >> hostBits) << hostBits;
    entries.push({ kind: "cidr", base, bits, family: parsed.family, text: token });
  }

  return { entries, invalid };
}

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
  onRefused?: (details: { ip: string; path: string }) => void;
}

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

    const clientIp = normaliseIp(req.ip);
    if (ipAllowed(clientIp, entries)) return next();

    options.onRefused?.({ ip: clientIp || "unknown", path: req.originalUrl || req.path });
    res.status(404).json({ message: "Not found" });
  };
}
