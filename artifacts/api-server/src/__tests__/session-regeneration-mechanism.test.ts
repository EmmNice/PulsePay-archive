import http from "http";
import type { AddressInfo } from "net";

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import express from "express";
import session from "express-session";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

function regenerateSession(req: any): Promise<"ok" | "error" | "timeout"> {
  return new Promise((resolve) => {
    if (typeof req.session?.regenerate !== "function") {
      resolve("ok");
      return;
    }
    const timer = setTimeout(() => resolve("timeout"), 5_000);
    req.session.regenerate((err: any) => {
      clearTimeout(timer);
      resolve(err ? "error" : "ok");
    });
  });
}

const app = express();
app.use(express.json());
app.use(
  session({
    secret: "a-test-secret-of-more-than-adequate-length",
    resave: false,
    saveUninitialized: false,
    rolling: true,
    cookie: { httpOnly: true, sameSite: "lax" },
  }),
);

app.post("/pre-auth", (req: any, res) => {
  req.session.pendingReactivation = { userId: "victim", startedAt: Date.now() };
  req.session.save(() => res.json({ sid: req.session.id }));
});

app.post("/login", async (req: any, res) => {
  const before = req.session.id;
  const outcome = await regenerateSession(req);
  if (outcome !== "ok") {
    res.status(503).json({ outcome });
    return;
  }
  req.session.userId = "u1";
  req.session.authProvider = "local";
  req.session.save((err: any) => {
    if (err) {
      res.status(503).json({ outcome: "save-failed" });
      return;
    }
    res.json({
      outcome,
      before,
      idSeenByHandler: req.session.id,
      userId: req.session.userId,
    });
  });
});

app.get("/whoami", (req: any, res) => {
  res.json({ sid: req.session.id, userId: req.session.userId ?? null, pending: req.session.pendingReactivation ?? null });
});

let server: http.Server;
let base: string;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", () => resolve());
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const sidOf = (res: Response): string | undefined =>
  res.headers.get("set-cookie")?.match(/connect\.sid=([^;]+)/)?.[1];

describe("regenerateSession on a real express-session", () => {
  it("issues a new session id and keeps the data written after it", async () => {
    const first = await fetch(`${base}/pre-auth`, { method: "POST" });
    const preAuthCookie = sidOf(first)!;
    expect(preAuthCookie).toBeTruthy();
    const { sid: preAuthSid } = (await first.json()) as any;

    const login = await fetch(`${base}/login`, {
      method: "POST",
      headers: { cookie: `connect.sid=${preAuthCookie}` },
    });
    const body = (await login.json()) as any;

    expect(body.outcome).toBe("ok");
    expect(body.userId).toBe("u1");
    expect(body.before).toBe(preAuthSid);
    expect(body.idSeenByHandler).not.toBe(preAuthSid);

    const newCookie = sidOf(login)!;
    expect(newCookie).toBeTruthy();
    const me = await fetch(`${base}/whoami`, { headers: { cookie: `connect.sid=${newCookie}` } });
    expect((await me.json()) as any).toMatchObject({ userId: "u1" });
  });

  it("kills the pre-auth session, so a planted cookie is worthless", async () => {
    const first = await fetch(`${base}/pre-auth`, { method: "POST" });
    const plantedCookie = sidOf(first)!;

    await fetch(`${base}/login`, {
      method: "POST",
      headers: { cookie: `connect.sid=${plantedCookie}` },
    });

    const stale = await fetch(`${base}/whoami`, {
      headers: { cookie: `connect.sid=${plantedCookie}` },
    });
    const body = (await stale.json()) as any;
    expect(body.userId).toBeNull();
    expect(body.pending).toBeNull();
  });

  it("does not carry the pre-auth marker into the authenticated session", async () => {
    const first = await fetch(`${base}/pre-auth`, { method: "POST" });
    const login = await fetch(`${base}/login`, {
      method: "POST",
      headers: { cookie: `connect.sid=${sidOf(first)!}` },
    });
    const me = await fetch(`${base}/whoami`, {
      headers: { cookie: `connect.sid=${sidOf(login)!}` },
    });
    expect(((await me.json()) as any).pending).toBeNull();
  });

  it("works when there was no session at all, which is the common case", async () => {
    const login = await fetch(`${base}/login`, { method: "POST" });
    const body = (await login.json()) as any;
    expect(body.outcome).toBe("ok");
    expect(body.userId).toBe("u1");
    expect(sidOf(login)).toBeTruthy();
  });

  it("reports ok rather than failing when the store has no regenerate", async () => {
    expect(await regenerateSession({ session: {} })).toBe("ok");
    expect(await regenerateSession({})).toBe("ok");
  });

  it("reports error rather than throwing when the store refuses", async () => {
    const outcome = await regenerateSession({
      session: { regenerate: (cb: any) => cb(new Error("store down")) },
    });
    expect(outcome).toBe("error");
  });
});
