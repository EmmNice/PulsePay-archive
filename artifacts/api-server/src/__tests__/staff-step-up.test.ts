import fs from "fs";
import path from "path";

import type { AddressInfo } from "net";

import express from "express";
import { describe, expect, it, vi } from "vitest";

/** Minimal request helper: real HTTP against an ephemeral port, no extra dependency. */
function request(app: express.Express) {
  const call = (method: string, url: string) => {
    const headers: Record<string, string> = {};
    const chain = {
      set(name: string, value: string) {
        headers[name] = value;
        return chain;
      },
      async send(body?: unknown): Promise<{ status: number; body: any }> {
        const server = await new Promise<import("http").Server>((resolve) => {
          const s = app.listen(0, "127.0.0.1", () => resolve(s));
        });
        try {
          const port = (server.address() as AddressInfo).port;
          const r = await fetch(`http://127.0.0.1:${port}${url}`, {
            method,
            headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
            body: body !== undefined ? JSON.stringify(body) : undefined,
          });
          const text = await r.text();
          let parsed: any = null;
          try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
          return { status: r.status, body: parsed };
        } finally {
          await new Promise((resolve) => server.close(() => resolve(null)));
        }
      },
    };
    return chain;
  };
  return {
    get: (u: string) => call("GET", u),
    post: (u: string) => call("POST", u),
    patch: (u: string) => call("PATCH", u),
  };
}

import {
  createStepUpGate,
  createStepUpService,
  memoryStepUpStore,
  registerStepUpRoutes,
  STEP_UP_RULES,
  stepUpActionFor,
  staffIdMatches,
  type StepUpDeps,
} from "../staff/stepUp";

const STAFF = { id: "acct-1", staffId: "PP2058", email: "emmy@pulsepay.com.ng", fullName: "Emmy Nice" };
const OTHER = { id: "acct-2", staffId: "PP1111", email: "ola@pulsepay.com.ng", fullName: "Ola" };

function harness() {
  const store = memoryStepUpStore();
  const audits: any[] = [];
  let clock = new Date("2026-10-28T10:00:00Z");
  const deps: StepUpDeps = {
    store,
    audit: async (e) => {
      audits.push(e);
    },
    now: () => clock,
  };
  const service = createStepUpService(deps);
  let who: typeof STAFF | null = STAFF;
  const authenticate = async (_req: any, res: any) => {
    if (!who) {
      res.status(401).json({ code: "ADMIN_2FA_REQUIRED" });
      return null;
    }
    return who;
  };
  const app = express();
  app.use(express.json());
  registerStepUpRoutes(app, { service, authenticate, clientIp: () => "1.2.3.4" });
  app.use(createStepUpGate({ service, authenticate }));
  const handled = vi.fn();
  app.patch("/api/admin/pricing-tiers/:id", (req, res) => {
    handled(req.stepUp);
    if (req.body?.fail) {
      res.status(400).json({ message: "bad input" });
      return;
    }
    res.json({ ok: true });
  });
  app.post("/api/admin/support/live/:id/messages", (_req, res) => res.json({ ok: true }));
  app.get("/api/admin/pricing-tiers", (_req, res) => res.json({ ok: true }));
  return {
    app,
    store,
    audits,
    handled,
    as: (s: typeof STAFF | null) => { who = s; },
    advance: (ms: number) => { clock = new Date(clock.getTime() + ms); },
  };
}

async function confirm(h: ReturnType<typeof harness>, target = "PATCH /api/admin/pricing-tiers/7") {
  const v = await request(h.app).post("/api/staff/step-up/verify").send({ target, staffId: "pp 2058" });
  expect(v.status).toBe(200);
  return String(v.body.token);
}

describe("which console actions need a step-up", () => {
  it("covers price changes, money, locks, compliance, cards, staff, reveals, broadcasts and content", () => {
    const cases: Array<[string, string, string]> = [
      ["PATCH", "/api/admin/pricing-tiers/5", "pricing.change"],
      ["PUT", "/api/admin/billers/discounts", "pricing.change"],
      ["PATCH", "/api/admin/controls/transfers_enabled", "controls.change"],
      ["PATCH", "/api/admin/users/u1/balance", "money.adjust"],
      ["POST", "/api/admin/transactions/12/refund", "money.adjust"],
      ["PATCH", "/api/admin/users/u1/pnd", "account.change"],
      ["PATCH", "/api/admin/compliance/users/u1/override", "account.change"],
      ["PATCH", "/api/admin/users/u1/pnd", "account.change"],
      ["POST", "/api/admin/fraud/alerts/9/review", "account.change"],
      ["POST", "/api/admin/cards/c1/freeze", "card.change"],
      ["PATCH", "/api/staff/accounts/a1/roles", "staff.change"],
      ["POST", "/api/staff/invites", "staff.change"],
      ["POST", "/api/admin/users/u1/reveal-contact", "pii.reveal"],
      ["POST", "/api/admin/notifications/send", "broadcast.send"],
      ["POST", "/api/admin/banners", "content.change"],
      ["POST", "/api/admin/content/images", "content.change"],
    ];
    for (const [m, p, a] of cases) expect(stepUpActionFor(m, p), `${m} ${p}`).toBe(a);
  });

  it("leaves reads, sign-in and day-to-day support work alone", () => {
    expect(stepUpActionFor("GET", "/api/admin/pricing-tiers")).toBeNull();
    expect(stepUpActionFor("POST", "/api/staff/auth/login")).toBeNull();
    expect(stepUpActionFor("POST", "/api/admin/support/live/1/messages")).toBeNull();
    expect(stepUpActionFor("POST", "/api/admin/email-broadcasts/preview")).toBeNull();
    expect(stepUpActionFor("POST", "/api/staff/step-up/verify")).toBeNull();
  });

  it("does not match a path that merely starts like a sensitive one", () => {
    expect(stepUpActionFor("PATCH", "/api/admin/users/u1/pnd-history")).toBeNull();
    expect(stepUpActionFor("POST", "/api/admin/banners-preview")).toBeNull();
  });

  it("every rule (apart from new or wildcard routes) names a route that really exists", () => {
    const src = ["routes/routes.ts", "staff/staffRoutes.ts", "localAuth.ts", "support/routes.ts", "email/adminRoutes.ts", "security/routes.ts"]
      .map((f) => path.resolve(__dirname, "..", f))
      .filter((f) => fs.existsSync(f))
      .map((f) => fs.readFileSync(f, "utf8"))
      .join("\n");
    const missing = STEP_UP_RULES.filter((r) => !r.path.includes("*") && !src.includes(`"${r.path}"`)).map((r) => r.path);
    expect(missing).toEqual([]);
  });
});

describe("Staff ID comparison", () => {
  it("ignores case and spaces but nothing else", () => {
    expect(staffIdMatches("pp 2058", "PP2058")).toBe(true);
    expect(staffIdMatches("PP2059", "PP2058")).toBe(false);
    expect(staffIdMatches("", "PP2058")).toBe(false);
    expect(staffIdMatches(undefined, "PP2058")).toBe(false);
  });
});

describe("the gate", () => {
  it("refuses a sensitive action with 428 and does not run the handler", async () => {
    const h = harness();
    const r = await request(h.app).patch("/api/admin/pricing-tiers/7").send({ fee: 10 });
    expect(r.status).toBe(428);
    expect(r.body).toMatchObject({ code: "STEP_UP_REQUIRED", action: "pricing.change", target: "PATCH /api/admin/pricing-tiers/7" });
    expect(h.handled).not.toHaveBeenCalled();
  });

  it("lets ordinary requests straight through", async () => {
    const h = harness();
    expect((await request(h.app).get("/api/admin/pricing-tiers").send()).status).toBe(200);
    expect((await request(h.app).post("/api/admin/support/live/1/messages").send({})).status).toBe(200);
  });

  it("answers 401, not 428, when nobody is signed in", async () => {
    const h = harness();
    h.as(null);
    expect((await request(h.app).patch("/api/admin/pricing-tiers/7").send({})).status).toBe(401);
  });

  it("allows the action once after Staff ID + emailed code, and never twice", async () => {
    const h = harness();
    const token = await confirm(h);
    const ok = await request(h.app).patch("/api/admin/pricing-tiers/7").set("X-Staff-Step-Up", token).send({});
    expect(ok.status).toBe(200);
    expect(h.handled).toHaveBeenCalledWith({ action: "pricing.change" });
    const again = await request(h.app).patch("/api/admin/pricing-tiers/7").set("X-Staff-Step-Up", token).send({});
    expect(again.status).toBe(428);
  });

  it("gives the grant back when the action itself fails, so a form typo does not need a second confirmation", async () => {
    const h = harness();
    const token = await confirm(h);
    const bad = await request(h.app).patch("/api/admin/pricing-tiers/7").set("X-Staff-Step-Up", token).send({ fail: true });
    expect(bad.status).toBe(400);
    const ok = await request(h.app).patch("/api/admin/pricing-tiers/7").set("X-Staff-Step-Up", token).send({});
    expect(ok.status).toBe(200);
  });

  it("binds the grant to the exact request: another tier, another action or another staff member is refused", async () => {
    const h = harness();
    const token = await confirm(h);
    expect((await request(h.app).patch("/api/admin/pricing-tiers/8").set("X-Staff-Step-Up", token).send({})).status).toBe(428);
    h.as(OTHER);
    expect((await request(h.app).patch("/api/admin/pricing-tiers/7").set("X-Staff-Step-Up", token).send({})).status).toBe(428);
  });

  it("expires the grant after five minutes", async () => {
    const h = harness();
    const token = await confirm(h);
    h.advance(5 * 60 * 1000 + 1);
    expect((await request(h.app).patch("/api/admin/pricing-tiers/7").set("X-Staff-Step-Up", token).send({})).status).toBe(428);
  });

  it("fails closed with 503 if the grant store is down", async () => {
    const h = harness();
    h.store.consumeGrant = async () => { throw new Error("db down"); };
    const r = await request(h.app).patch("/api/admin/pricing-tiers/7").set("X-Staff-Step-Up", "anything").send({});
    expect(r.status).toBe(503);
    expect(h.handled).not.toHaveBeenCalled();
  });
});

describe("confirming", () => {
  const target = "PATCH /api/admin/pricing-tiers/7";

  it("needs only the signed-in staff member's own Staff ID: no email, no code", async () => {
    const h = harness();
    const v = await request(h.app).post("/api/staff/step-up/verify").send({ target, staffId: "PP2058" });
    expect(v.status).toBe(200);
    expect(v.body.factor).toBe("staff_id");
    expect(typeof v.body.token).toBe("string");
  });

  it("rejects someone else's Staff ID, or none, and records the attempt", async () => {
    const h = harness();
    for (const staffId of ["PP1111", "", undefined]) {
      const r = await request(h.app).post("/api/staff/step-up/verify").send({ target, staffId });
      expect(r.status).toBe(403);
      expect(r.body.code).toBe("STEP_UP_STAFF_ID_MISMATCH");
    }
    expect(h.audits.at(-1)).toMatchObject({ action: "STAFF_STEP_UP_FAIL", metadata: { reason: "staff_id_mismatch" } });
    expect(h.store.grants.size).toBe(0);
  });

  it("refuses an action that is not on the list", async () => {
    const h = harness();
    const r = await request(h.app).post("/api/staff/step-up/verify").send({ target: "POST /api/admin/support/live/1/messages", staffId: "PP2058" });
    expect(r.status).toBe(400);
  });

  it("records every confirmation with the action and the Staff ID", async () => {
    const h = harness();
    await confirm(h);
    expect(h.audits.at(-1)).toMatchObject({ staffId: "PP2058", action: "STAFF_STEP_UP_OK", metadata: { factor: "staff_id", action: "pricing.change" } });
  });

  it("the source sends no email and asks for no code", () => {
    const src = fs.readFileSync(path.resolve(__dirname, "../staff/stepUp.ts"), "utf8") + fs.readFileSync(path.resolve(__dirname, "../staff/stepUpWiring.ts"), "utf8");
    expect(src).not.toMatch(/sendEmail|emailDeliverable|randomInt\(100000/);
  });
});

describe("wiring", () => {
  const app = fs.readFileSync(path.resolve(__dirname, "../app.ts"), "utf8");
  it("is mounted before the routes it guards", () => {
    const gate = app.indexOf("installStaffStepUp(app);");
    const routes = app.indexOf("await registerRoutes(httpServer, app);");
    expect(gate).toBeGreaterThan(-1);
    expect(gate).toBeLessThan(routes);
  });
  it("allows the grant header through CORS", () => {
    expect(app).toContain("X-Staff-Step-Up");
  });
});
