/*
 * The customer's real IP address, behind Cloudflare.
 *
 * pulsepay.com.ng is served through Cloudflare, then CloudFront and the load balancer, then this process. Express is
 * set to trust one proxy hop, so `req.ip` resolved to the CLOUDFLARE EDGE that forwarded the request
 * — the "172.71.182.157" in a reported sign-in alert is a Cloudflare address. Every customer in a
 * city therefore shared a handful of addresses: in alerts, in device recognition, in sessions, and
 * as the key for every per-IP rate limit.
 *
 * Cloudflare puts the visitor's address in `CF-Connecting-IP`. That header is only believed when
 * the hop that reached the origin is itself inside Cloudflare's published ranges, so somebody calling
 * the origin directly cannot choose their own address by sending the header.
 *
 * Ranges: https://www.cloudflare.com/ips/ (checked 2026-10). Update if Cloudflare adds a range.
 */
import net from "node:net";
import type { NextFunction, Request, Response } from "express";

const CLOUDFLARE_V4 = [
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18",
  "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17",
  "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
];
const CLOUDFLARE_V6 = [
  "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32",
  "2a06:98c0::/29", "2c0f:f248::/32",
];

const cloudflare = new net.BlockList();
for (const range of CLOUDFLARE_V4) {
  const [addr, bits] = range.split("/");
  cloudflare.addSubnet(addr!, Number(bits), "ipv4");
}
for (const range of CLOUDFLARE_V6) {
  const [addr, bits] = range.split("/");
  cloudflare.addSubnet(addr!, Number(bits), "ipv6");
}

/** "::ffff:1.2.3.4" → "1.2.3.4"; anything that is not an address → null. */
export function normaliseAddress(value: unknown): string | null {
  let v = String(value ?? "").trim();
  if (v.toLowerCase().startsWith("::ffff:") && net.isIPv4(v.slice(7))) v = v.slice(7);
  return net.isIP(v) ? v : null;
}

export function isCloudflareAddress(value: unknown): boolean {
  const ip = normaliseAddress(value);
  if (!ip) return false;
  return cloudflare.check(ip, net.isIPv6(ip) ? "ipv6" : "ipv4");
}

/** The visitor's address, given the hop that reached us and Cloudflare's header. */
export function resolveClientAddress(peer: unknown, cfConnectingIp: unknown): string | null {
  const hop = normaliseAddress(peer);
  if (hop && isCloudflareAddress(hop)) {
    const visitor = normaliseAddress(Array.isArray(cfConnectingIp) ? cfConnectingIp[0] : cfConnectingIp);
    if (visitor) return visitor;
  }
  return hop;
}

/**
 * Make `req.ip` the visitor's address for everything downstream — rate limits, alerts, sessions,
 * device recognition, allowlists — so no consumer has to remember to do it. Mount immediately after
 * `trust proxy` is set and before anything reads `req.ip`.
 */
/**
 * `CloudFront-Viewer-Address` is "<ip>:<port>" (IPv6 unbracketed). Returns the address part.
 */
export function addressFromViewerHeader(value: unknown): string | null {
  const raw = String(Array.isArray(value) ? value[0] : (value ?? "")).trim();
  const cut = raw.lastIndexOf(":");
  if (cut <= 0) return null;
  return normaliseAddress(raw.slice(0, cut));
}

/**
 * On AWS the load balancer is internal and reachable only through CloudFront, so `req.ip` is a
 * CloudFront edge. `TRUST_CLOUDFRONT_VIEWER_ADDRESS=true` (set only by the AWS stack) makes the
 * viewer header the hop instead. If Cloudflare sits in front of CloudFront, that hop is a
 * Cloudflare address and `CF-Connecting-IP` then resolves the visitor as before.
 */
const trustCloudFrontViewer = process.env.TRUST_CLOUDFRONT_VIEWER_ADDRESS === "true";

export function cloudflareClientIp(req: Request, _res: Response, next: NextFunction): void {
  const peer = (trustCloudFrontViewer && addressFromViewerHeader(req.headers["cloudfront-viewer-address"])) || req.ip;
  const resolved = resolveClientAddress(peer, req.headers["cf-connecting-ip"]);
  if (resolved && resolved !== req.ip) {
    Object.defineProperty(req, "ip", { value: resolved, configurable: true, enumerable: true });
  }
  next();
}
