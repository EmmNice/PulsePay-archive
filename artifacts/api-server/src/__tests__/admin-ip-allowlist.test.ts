import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  adminIpAllowlist,
  ipAllowed,
  normaliseIp,
  parseAllowlist,
} from "../adminIpAllowlist";

const ENV_KEYS = ["ADMIN_IP_ALLOWLIST_ENABLED", "ADMIN_ALLOWED_IPS"] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.restoreAllMocks();
});

function run(ip: string, url = "/api/admin/users") {
  const refusals: { ip: string; path: string }[] = [];
  const middleware = adminIpAllowlist({ onRefused: (d) => refusals.push(d) });
  const res = {
    statusCode: 0,
    body: null as any,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: any) { this.body = payload; return this; },
  };
  let nexted = false;
  middleware({ ip, originalUrl: url, path: url } as any, res as any, () => { nexted = true; });
  return { nexted, status: res.statusCode, body: res.body, refusals };
}

describe("parsing ADMIN_ALLOWED_IPS", () => {
  it("accepts single addresses", () => {
    const { entries, invalid } = parseAllowlist("203.0.113.7, 198.51.100.9");
    expect(invalid).toEqual([]);
    expect(entries).toHaveLength(2);
  });

  it("accepts IPv4 and IPv6 ranges, because real egress is a range", () => {
    const { entries, invalid } = parseAllowlist("198.51.100.0/24,2001:db8::/32");
    expect(invalid).toEqual([]);
    expect(entries.map((e) => e.kind)).toEqual(["cidr", "cidr"]);
  });

  it("normalises a range written from a host address", () => {
    // 203.0.113.37/24 is how an operator actually types it: the address they were
    // given, with the mask they were told. Treating that as "no addresses match"
    // would be technically defensible and practically useless.
    const { entries } = parseAllowlist("203.0.113.37/24");
    expect(ipAllowed("203.0.113.1", entries)).toBe(true);
    expect(ipAllowed("203.0.113.254", entries)).toBe(true);
  });

  it("drops a malformed entry instead of throwing at boot", () => {
    const { entries, invalid } = parseAllowlist("203.0.113.7,not-an-ip,198.51.100.0/33,10.0.0.0/8");
    expect(invalid).toEqual(["not-an-ip", "198.51.100.0/33"]);
    expect(entries).toHaveLength(2);
  });

  it("never widens the allowlist through a malformed entry", () => {
    // The failure mode of a typo must be a locked-out admin, not an open door.
    const { entries } = parseAllowlist("garbage/24");
    expect(entries).toEqual([]);
    expect(ipAllowed("203.0.113.7", entries)).toBe(false);
  });

  it("ignores empty entries and stray whitespace", () => {
    const { entries, invalid } = parseAllowlist(" 203.0.113.7 , ,, ");
    expect(invalid).toEqual([]);
    expect(entries).toHaveLength(1);
  });
});

describe("matching a client address", () => {
  it("unwraps the IPv4-mapped IPv6 form Node reports on a dual-stack socket", () => {
    expect(normaliseIp("::ffff:203.0.113.7")).toBe("203.0.113.7");
    const { entries } = parseAllowlist("203.0.113.7");
    // Without the unwrap this is the case that silently blocks every legitimate
    // admin on an IPv6-enabled host.
    expect(ipAllowed("::ffff:203.0.113.7", entries)).toBe(true);
  });

  it("matches inside a /24 and rejects the address next door", () => {
    const { entries } = parseAllowlist("198.51.100.0/24");
    expect(ipAllowed("198.51.100.255", entries)).toBe(true);
    expect(ipAllowed("198.51.101.0", entries)).toBe(false);
  });

  it("respects a narrow mask", () => {
    const { entries } = parseAllowlist("198.51.100.8/29");
    expect(ipAllowed("198.51.100.8", entries)).toBe(true);
    expect(ipAllowed("198.51.100.15", entries)).toBe(true);
    expect(ipAllowed("198.51.100.16", entries)).toBe(false);
    expect(ipAllowed("198.51.100.7", entries)).toBe(false);
  });

  it("treats /32 as a single host", () => {
    const { entries } = parseAllowlist("203.0.113.7/32");
    expect(ipAllowed("203.0.113.7", entries)).toBe(true);
    expect(ipAllowed("203.0.113.8", entries)).toBe(false);
  });

  it("matches IPv6 ranges, including the compressed form", () => {
    const { entries } = parseAllowlist("2001:db8::/32");
    expect(ipAllowed("2001:db8::1", entries)).toBe(true);
    expect(ipAllowed("2001:db8:ffff:ffff::abcd", entries)).toBe(true);
    expect(ipAllowed("2001:db9::1", entries)).toBe(false);
  });

  it("does not let an IPv4 address fall inside an IPv6 range", () => {
    // Both are integers underneath; comparing them without checking the family is a
    // real way to accidentally allow the entire IPv4 internet.
    const { entries } = parseAllowlist("::/0");
    expect(ipAllowed("203.0.113.7", entries)).toBe(false);
  });

  it("rejects an empty or unparseable client address", () => {
    const { entries } = parseAllowlist("0.0.0.0/0");
    expect(ipAllowed("", entries)).toBe(false);
    expect(ipAllowed("not-an-ip", entries)).toBe(false);
  });
});

describe("the middleware", () => {
  it("is a no-op when the flag is unset, so no deploy is broken by merging this", () => {
    delete process.env.ADMIN_IP_ALLOWLIST_ENABLED;
    process.env.ADMIN_ALLOWED_IPS = "203.0.113.7";
    const r = run("8.8.8.8");
    expect(r.nexted).toBe(true);
    expect(r.status).toBe(0);
  });

  it("is a no-op when the flag is any value other than true", () => {
    process.env.ADMIN_IP_ALLOWLIST_ENABLED = "1";
    process.env.ADMIN_ALLOWED_IPS = "203.0.113.7";
    expect(run("8.8.8.8").nexted).toBe(true);
  });

  it("fails CLOSED when enabled with no list", () => {
    /*
     * The alternative — log a warning and continue — means an operator who switched
     * the control on believes the console is address-restricted while it is open to
     * the internet. A 503 is loud, immediate, and fixed by supplying the list or
     * unsetting the flag.
     */
    process.env.ADMIN_IP_ALLOWLIST_ENABLED = "true";
    process.env.ADMIN_ALLOWED_IPS = "";
    const r = run("203.0.113.7");
    expect(r.nexted).toBe(false);
    expect(r.status).toBe(503);
  });

  it("fails CLOSED when every configured entry is unparseable", () => {
    process.env.ADMIN_IP_ALLOWLIST_ENABLED = "true";
    process.env.ADMIN_ALLOWED_IPS = "office-vpn,10.0.0.0/44";
    const r = run("203.0.113.7");
    expect(r.status).toBe(503);
  });

  it("admits an allowlisted address", () => {
    process.env.ADMIN_IP_ALLOWLIST_ENABLED = "true";
    process.env.ADMIN_ALLOWED_IPS = "198.51.100.0/24,203.0.113.7";
    expect(run("198.51.100.42").nexted).toBe(true);
    expect(run("203.0.113.7").nexted).toBe(true);
  });

  it("answers an unrecognised address with 404, not 403", () => {
    // A 403 confirms that this host serves an admin API and that the only obstacle is
    // an address check. That is the map an attacker is trying to draw.
    process.env.ADMIN_IP_ALLOWLIST_ENABLED = "true";
    process.env.ADMIN_ALLOWED_IPS = "203.0.113.7";
    const r = run("8.8.8.8");
    expect(r.nexted).toBe(false);
    expect(r.status).toBe(404);
    expect(r.body).toEqual({ message: "Not found" });
  });

  it("records the refusal with the address and the path", () => {
    process.env.ADMIN_IP_ALLOWLIST_ENABLED = "true";
    process.env.ADMIN_ALLOWED_IPS = "203.0.113.7";
    const r = run("8.8.8.8", "/api/admin/users/u1/balance");
    expect(r.refusals).toEqual([{ ip: "8.8.8.8", path: "/api/admin/users/u1/balance" }]);
  });

  it("re-reads its configuration per request, so a rotation needs no restart", () => {
    process.env.ADMIN_IP_ALLOWLIST_ENABLED = "true";
    process.env.ADMIN_ALLOWED_IPS = "203.0.113.7";
    expect(run("198.51.100.1").status).toBe(404);
    process.env.ADMIN_ALLOWED_IPS = "203.0.113.7,198.51.100.1";
    expect(run("198.51.100.1").nexted).toBe(true);
  });
});

describe("the allowlist cannot be talked past with a header", () => {
  const source = readFileSync(join(__dirname, "../adminIpAllowlist.ts"), "utf8");
  const security = readFileSync(join(__dirname, "../security.ts"), "utf8");

  it("derives the client address from req.ip only", () => {
    // The proxy APPENDS to X-Forwarded-For, so its left-most element is caller-supplied:
    // trusting it would let anyone claim an allowlisted office address.
    expect(source).toContain("normaliseIp(req.ip)");
    // The code shape, not the phrase: the reasoning above appears in this file's own
    // comments, and an assertion on the word would fail on the explanation of the fix.
    expect(source).not.toMatch(/req\.headers\[["']x-forwarded-for/i);
  });

  it("keys the admin brute-force block on req.ip too", () => {
    const at = security.indexOf("export function adminIpBlockCheck");
    const body = security.slice(at, security.indexOf("\n}", at));
    // This read the left-most X-Forwarded-For, so an attacker could present a new key
    // per attempt and never accumulate a count.
    expect(body).not.toMatch(/req\.headers\[["']x-forwarded-for/i);
    expect(body).toContain("req.ip");
  });
});

describe("it is mounted where refusals are still recorded", () => {
  const routes = readFileSync(join(__dirname, "../routes/routes.ts"), "utf8");

  it("sits under /api/admin", () => {
    expect(routes).toContain("adminIpAllowlist({");
  });

  it("runs after the audit recorder, so a refused attempt is written down", () => {
    const audit = routes.indexOf("adminAuditTrail(async (req: any)");
    const allow = routes.indexOf("adminIpAllowlist({");
    expect(audit).toBeGreaterThan(-1);
    expect(allow).toBeGreaterThan(audit);
  });

  it("runs before the admin gate, so an unknown network never reaches a password", () => {
    const allow = routes.indexOf("adminIpAllowlist({");
    const gate = routes.indexOf("const isAdminMiddleware");
    expect(gate).toBeGreaterThan(allow);
  });

  it("reports the refusal as a security event", () => {
    expect(routes).toContain('logSecurityEvent("admin_ip_refused"');
  });
});


/*
 * ── Against a real Express stack ────────────────────────────────────────────────
 *
 * The tests above call the middleware with a hand-made request object, which proves the
 * matching logic but assumes `req.ip` resolves the way I claim. That resolution is the
 * whole security argument — "the caller cannot name an allowlisted address" — and it is
 * a property of Express's `trust proxy` setting, not of this module. So it is tested
 * through a real app, over a real socket.
 *
 * `http.request` rather than `fetch`: Node's fetch honours the proxy environment
 * variables, and in a sandbox that has one it will happily return a response that did
 * not come from the server under test. That very nearly went into this file as proof.
 */
import express from "express";
import http from "node:http";

function get(port: number, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: "/api/admin/stats", method: "GET", headers },
      (res) => { res.resume(); resolve(res.statusCode ?? 0); },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("trust-proxy resolution, over a socket", () => {
  let server: http.Server;
  let port = 0;

  beforeEach(async () => {
    const app = express();
    // Exactly the production setting from app.ts.
    app.set("trust proxy", 1);
    app.use("/api/admin", adminIpAllowlist());
    app.get("/api/admin/stats", (_req, res) => { res.status(200).json({ ok: true }); });
    server = await new Promise<http.Server>((resolve) => {
      const s = app.listen(0, "127.0.0.1", () => resolve(s));
    });
    port = (server.address() as any).port;
    process.env.ADMIN_IP_ALLOWLIST_ENABLED = "true";
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("admits the address the proxy appended", async () => {
    // One real hop: the proxy appends the true client address, so it is last.
    process.env.ADMIN_ALLOWED_IPS = "198.51.100.5";
    expect(await get(port, { "X-Forwarded-For": "198.51.100.5" })).toBe(200);
  });

  it("ignores an address the CALLER put in front of the proxy's entry", async () => {
    /*
     * This is the attack the control has to survive. The caller sends
     * `X-Forwarded-For: 203.0.113.99` claiming to be head office; the proxy appends the
     * real client, giving `203.0.113.99, 198.51.100.5`. A left-most read admits them.
     * With trust proxy = 1 Express counts back from the right, so the allowlisted value
     * the caller supplied is never consulted.
     */
    process.env.ADMIN_ALLOWED_IPS = "203.0.113.99";
    expect(await get(port, { "X-Forwarded-For": "203.0.113.99, 198.51.100.5" })).toBe(404);
  });

  it("still admits when the appended address is the allowlisted one", async () => {
    process.env.ADMIN_ALLOWED_IPS = "198.51.100.0/24";
    expect(await get(port, { "X-Forwarded-For": "203.0.113.99, 198.51.100.5" })).toBe(200);
  });

  it("blocks a direct connection from an address outside the list", async () => {
    process.env.ADMIN_ALLOWED_IPS = "198.51.100.0/24";
    // No XFF at all: req.ip is the socket address, which is loopback here.
    expect(await get(port, {})).toBe(404);
  });

  it("admits a loopback client when loopback is allowlisted, in either notation", async () => {
    // Node reports loopback as ::ffff:127.0.0.1 or ::1 depending on the socket; both
    // must work or the control is unusable on half of all hosts.
    process.env.ADMIN_ALLOWED_IPS = "127.0.0.1,::1";
    expect(await get(port, {})).toBe(200);
  });

  it("fails closed over the wire too, not just in the unit test", async () => {
    process.env.ADMIN_ALLOWED_IPS = "";
    expect(await get(port, { "X-Forwarded-For": "198.51.100.5" })).toBe(503);
  });
});
