import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";

/*
 * The pre-flight security gate (src/security/gate.ts): which requests it refuses, what the refusal
 * looks like, and that no PIN-gated money route registered anywhere in the API is missing from it.
 */

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
vi.mock("../db", () => ({ get db() { return {}; }, pool: {} }));

const { securityGateRuleFor, gateRefuses, securityRestrictionGate, SECURITY_GATE_RULES } = await import("../security/gate");
const { DURESS_COVER, EMERGENCY_LOCK_REFUSAL, refusalForRejectionCode } = await import("../security/policy");

const SRC = path.resolve(__dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

const MONEY_OUT: Array<[string, string]> = [
  ["POST", "/api/airtime/topup"],
  ["POST", "/api/data/topup"],
  ["POST", "/api/electricity/pay"],
  ["POST", "/api/cable/pay"],
  ["POST", "/api/subscriptions"],
  ["POST", "/api/subscriptions/12/resume"],
  ["POST", "/api/transfers/internal"],
  ["POST", "/api/transfers/external"],
  ["POST", "/api/scheduled-transfers"],
  ["POST", "/api/scheduled-transfers/9/resume"],
  ["POST", "/api/cards/create"],
  ["POST", "/api/cards/abc/fund"],
  ["POST", "/api/cards/abc/withdraw"],
  ["POST", "/api/cards/abc/reveal"],
  ["POST", "/api/cards/abc/unfreeze"],
  ["POST", "/api/cards/abc/unarchive"],
  ["POST", "/api/cards/abc/pin/set"],
  ["PATCH", "/api/cards/abc/controls"],
  ["DELETE", "/api/cards/abc"],
  ["POST", "/api/vault/3/deposit"],
  ["POST", "/api/vault/3/auto-fund"],
  ["PATCH", "/api/vault/auto-fund/4"],
  ["POST", "/api/vault/auto-fund/4/pause"],
  ["POST", "/api/vouchers/purchase"],
  ["POST", "/api/vouchers/7/reveal"],
  ["POST", "/api/money-manager/salary/events/5/allocate"],
  ["PUT", "/api/money-manager/salary"],
  ["POST", "/api/wallet/fund-card/charge-saved"],
  ["POST", "/api/fin/actions/act-1/confirm"],
  // other ways to approve a payment, and new ways in
  ["POST", "/api/auth/biometric/pin/authorize"],
  ["POST", "/api/auth/biometric/pin/enroll"],
  ["POST", "/api/auth/biometric/enroll"],
  ["POST", "/api/auth/webauthn/authorize/verify"],
  ["POST", "/api/auth/webauthn/register/verify"],
  // sensitive changes
  ["PATCH", "/api/auth/password"],
  ["PATCH", "/api/auth/profile"],
  ["POST", "/api/profile/change-requests"],
  ["POST", "/api/user/pin/set"],
  ["POST", "/api/pin/reset-request"],
  ["POST", "/api/pin/reset-verify"],
  ["POST", "/api/pin/change-codes"],
  ["DELETE", "/api/auth/account"],
  ["POST", "/api/security/duress-pin"],
  // identity system: a new face would vouch for a later recovery
  ["POST", "/api/identity/facial/enrollment/initiate"],
  ["POST", "/api/identity/facial/consent/withdraw"],
  ["POST", "/api/identity/corrections"],
];

const ALLOWED: Array<[string, string]> = [
  ["GET", "/api/wallet"],
  ["GET", "/api/transactions"],
  ["GET", "/api/cards"],
  ["POST", "/api/auth/login"],
  ["POST", "/api/auth/logout"],
  ["POST", "/api/auth/reactivate"],
  ["POST", "/api/security/emergency-lock"],
  ["GET", "/api/security/protection"],
  ["POST", "/api/security/recovery/start"],
  ["POST", "/api/security/recovery/verify-face"],
  ["POST", "/api/support/tickets"],
  ["POST", "/api/wallet/fund-card/initialize"],
  ["POST", "/api/transactions/statement"],
  ["POST", "/api/transfers/resolve-account"],
  ["DELETE", "/api/sessions/4"],
  // the recovery's own liveness check must stay reachable while locked
  ["POST", "/api/security/recovery/face/start"],
  ["POST", "/api/security/recovery/face/confirm"],
  ["POST", "/api/identity/facial/sessions/0b3c5f2e-1111-4222-8333-944445555666/complete"],
  ["POST", "/api/identity/facial/capture/config"],
];

describe("which requests the gate refuses", () => {
  it.each(MONEY_OUT)("%s %s is refused under DURESS and EMERGENCY_LOCK", (m, p) => {
    const rule = securityGateRuleFor(m, p);
    expect(rule).not.toBeNull();
    expect(gateRefuses("DURESS", rule)).toBe(true);
    expect(gateRefuses("EMERGENCY_LOCK", rule)).toBe(true);
    expect(gateRefuses(null, rule)).toBe(false);
  });

  it.each(ALLOWED)("%s %s is let through", (m, p) => {
    expect(gateRefuses("EMERGENCY_LOCK", securityGateRuleFor(m, p))).toBe(false);
    expect(gateRefuses("DURESS", securityGateRuleFor(m, p))).toBe(false);
  });

  it("cannot be dodged with case, a trailing slash, doubled slashes or a query string", () => {
    for (const p of ["/API/Transfers/Internal", "/api/transfers/internal/", "/api//transfers/internal", "/api/transfers/internal?x=1"]) {
      expect(gateRefuses("DURESS", securityGateRuleFor("POST", p))).toBe(true);
    }
    expect(gateRefuses("DURESS", securityGateRuleFor("post", "/api/transfers/internal"))).toBe(true);
  });

  it("removing the duress PIN works under duress (the route asks for the real PIN and password), waits under a lock", () => {
    const rule = securityGateRuleFor("DELETE", "/api/security/duress-pin");
    expect(gateRefuses("DURESS", rule)).toBe(false);
    expect(gateRefuses("EMERGENCY_LOCK", rule)).toBe(true);
    // Setting or changing one is still refused under either.
    expect(gateRefuses("DURESS", securityGateRuleFor("POST", "/api/security/duress-pin"))).toBe(true);
  });

  it("card freeze: refused under duress (cards must look untouched), allowed under an explicit lock", () => {
    const rule = securityGateRuleFor("POST", "/api/cards/abc/freeze");
    expect(gateRefuses("DURESS", rule)).toBe(true);
    expect(gateRefuses("EMERGENCY_LOCK", rule)).toBe(false);
  });
});

/** Paths of every route registered with requirePinForDebit, resolved from shared-routes.ts. */
function pinGatedRoutes(): Array<[string, string]> {
  const shared = read("shared-routes.ts");
  const resolve = (expr: string): string | null => {
    if (expr.startsWith('"') || expr.startsWith("`")) return expr.slice(1, -1);
    const key = expr.replace(/^api\./, "").replace(/\.path$/, "").split(".").pop()!;
    const m = new RegExp(`${key}:\\s*\\{[\\s\\S]*?path:\\s*'([^']+)'`).exec(shared);
    return m ? m[1] : null;
  };
  const out: Array<[string, string]> = [];
  for (const f of ["routes/routes.ts", "vouchers/routes.ts", "moneyManager/routes.ts", "localAuth.ts"]) {
    const s = read(f);
    const re = /\b(?:app|router)\.(post|put|patch|delete)\(\s*("[^"]+"|`[^`]+`|api\.[\w.]+)([\s\S]*?)async \(/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(s))) {
      if (!/requirePinForDebit\(/.test(m[3])) continue;
      const p = resolve(m[2]);
      if (p) out.push([m[1].toUpperCase(), p]);
    }
  }
  return out;
}

describe("no PIN-gated money route is missing from the gate", () => {
  const routes = pinGatedRoutes();
  // Vault withdraw moves money back INTO the wallet; it stays reachable from the gate, and the PIN
  // gate itself refuses it once restricted (checkPinForDebit checks the restriction first).
  // Pausing a schedule only reduces what can leave. Both stay reachable at the gate and are refused
  // by the PIN gate once restricted anyway.
  const INTO_WALLET = new Set(["POST /api/vault/:id/withdraw", "POST /api/scheduled-transfers/:id/pause"]);

  it("found the PIN-gated routes", () => {
    expect(routes.length).toBeGreaterThanOrEqual(15);
  });

  it.each(routes)("%s %s", (m, p) => {
    if (INTO_WALLET.has(`${m} ${p}`)) return;
    const concrete = p.replace(/:[A-Za-z]+/g, "x1");
    expect(gateRefuses("DURESS", securityGateRuleFor(m, concrete)), `${m} ${p} is PIN-gated but not in SECURITY_GATE_RULES`).toBe(true);
  });

  it("every inline checkPinForDebit route is covered too", () => {
    for (const [m, p] of [["POST", "/api/transfers/internal"], ["POST", "/api/transfers/external"], ["DELETE", "/api/cards/x1"], ["POST", "/api/cards/x1/pin/set"], ["POST", "/api/fin/actions/x1/confirm"], ["POST", "/api/auth/biometric/pin/enroll"], ["POST", "/api/auth/webauthn/register/verify"]] as const) {
      expect(gateRefuses("DURESS", securityGateRuleFor(m, p))).toBe(true);
    }
  });

  it("every rule is a real route path pattern", () => {
    for (const r of SECURITY_GATE_RULES) expect(r.path.startsWith("/api/")).toBe(true);
  });
});

describe("what a refusal looks like", () => {
  it("the duress cover is byte-for-byte the kill-switch reply customers already see", () => {
    const routes = read("routes/routes.ts");
    expect(routes).toContain('res.status(503).json({ message: `This service is currently unavailable.`, code: "SERVICE_DISABLED" })');
    expect(DURESS_COVER).toEqual({ status: 503, body: { code: "SERVICE_DISABLED", message: "This service is currently unavailable." } });
  });

  it("an in-transaction refusal is answered in the same shape as the gate's", () => {
    expect(refusalForRejectionCode("SERVICE_DISABLED")).toEqual({ status: 503, body: { ...DURESS_COVER.body } });
    expect(refusalForRejectionCode("EMERGENCY_LOCK_ACTIVE")).toEqual({ status: 403, body: { ...EMERGENCY_LOCK_REFUSAL.body } });
    expect(refusalForRejectionCode("DAILY_LIMIT_EXCEEDED")).toBeNull();
  });

  it("the duress cover mentions nothing about security, duress, locks or restrictions", () => {
    expect(JSON.stringify(DURESS_COVER)).not.toMatch(/duress|lock|restrict|security|protect/i);
  });
});

function run(gate: any, req: any) {
  return new Promise<{ status?: number; body?: any; next: boolean }>((resolve) => {
    const res: any = { status(c: number) { this.code = c; return this; }, json(b: any) { resolve({ status: this.code, body: b, next: false }); } };
    void gate(req, res, () => resolve({ next: true }));
  });
}

describe("the middleware", () => {
  const req = (method: string, url: string, userId?: string) => ({ method, originalUrl: url, session: userId ? { userId } : {}, headers: {} });

  it("answers a restricted customer before the route runs", async () => {
    const gate = securityRestrictionGate(async () => "DURESS");
    expect(await run(gate, req("POST", "/api/transfers/internal", "u1"))).toEqual({ status: 503, body: DURESS_COVER.body, next: false });
    const lock = securityRestrictionGate(async () => "EMERGENCY_LOCK");
    expect(await run(lock, req("POST", "/api/cards/c1/fund", "u1"))).toEqual({ status: 403, body: EMERGENCY_LOCK_REFUSAL.body, next: false });
  });

  it("does not even read the restriction for routes it does not cover, or without a session", async () => {
    const read = vi.fn(async () => "DURESS" as const);
    const gate = securityRestrictionGate(read);
    expect(await run(gate, req("GET", "/api/wallet", "u1"))).toEqual({ next: true });
    expect(await run(gate, req("POST", "/api/transfers/internal"))).toEqual({ next: true });
    expect(read).not.toHaveBeenCalled();
  });

  it("lets an unrestricted customer through", async () => {
    expect(await run(securityRestrictionGate(async () => null), req("POST", "/api/transfers/internal", "u1"))).toEqual({ next: true });
  });

  it("fails closed if the restriction cannot be read", async () => {
    const gate = securityRestrictionGate(async () => { throw new Error("db down"); });
    expect(await run(gate, req("POST", "/api/transfers/external", "u1"))).toMatchObject({ status: 503, next: false });
  });
});

describe("wiring", () => {
  it("the gate is mounted straight after the session is installed, before any route", () => {
    const routes = read("routes/routes.ts");
    const auth = routes.indexOf("await setupAuth(app);");
    const gate = routes.indexOf("app.use(securityRestrictionGate());");
    expect(auth).toBeGreaterThan(0);
    expect(gate).toBeGreaterThan(auth);
    expect(routes.slice(auth, gate)).not.toMatch(/\bapp\.(get|post|put|patch|delete)\(/);
    // No customer mutation is registered before the session (and so before the gate) exists.
    expect(routes.slice(0, auth).match(/\bapp\.(post|put|patch|delete)\(\s*["`]\/api\/(?!webhooks|admin)/g)).toBeNull();
  });

  it("the boot chain runs the migration", () => {
    expect(read("app.ts")).toContain("await runSecurityRestrictionMigration();");
  });

  it("every new staff action needs the console step-up", async () => {
    const { stepUpActionFor } = await import("../staff/stepUp");
    for (const p of [
      "/api/admin/security/users/u1/emergency-lock",
      "/api/admin/security/users/u1/recovery",
      "/api/admin/security/recovery/r1/review",
      "/api/admin/security/recovery/r1/approve-second",
      "/api/admin/security/recovery/r1/override",
    ]) expect(stepUpActionFor("POST", p)).toBe("account.change");
  });

  it("the staff routes require the right permissions", () => {
    const s = read("security/routes.ts");
    expect(s).toMatch(/"\/api\/admin\/security\/incidents", isAdmin, requirePermission\("fraud\.review"\)/);
    expect(s).toMatch(/"\/api\/admin\/security\/users\/:userId\/recovery", isAdmin, requirePermission\("accounts\.unrestrict"\)/);
    expect(s).toMatch(/"\/api\/admin\/security\/recovery\/:id\/approve-second", isAdmin, requirePermission\("accounts\.unrestrict"\)/);
    expect(s).toMatch(/"\/api\/admin\/security\/recovery\/:id\/override", isAdmin, requirePermission\("security\.manage"\)/);
  });

  it("nothing but recovery can clear the restriction", () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== "__tests__" && e.name !== "node_modules") walk(p); continue; }
        if (!p.endsWith(".ts") || p.includes(".test.")) continue;
        const s = fs.readFileSync(p, "utf8");
        if (/security_restriction\s*=\s*NULL/i.test(s) || /securityRestriction:\s*null/.test(s)) offenders.push(path.relative(SRC, p));
      }
    };
    walk(SRC);
    expect(offenders).toEqual(["security/restriction.ts"]);
    expect(read("security/restriction.ts").match(/security_restriction = NULL/g)?.length).toBe(1);
  });
});
