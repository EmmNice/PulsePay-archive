import { describe, it, expect, afterEach } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

const { terminalErrorHandler } = await import("../http-errors");

const appSource = (await import("node:fs")).readFileSync(
  (await import("node:path")).join(__dirname, "..", "app.ts"),
  "utf8",
);
function limitFromSource(name: string): string {
  const m = appSource.match(new RegExp(`${name} = "([^"]+)"`));
  expect(m, `${name} could not be read from app.ts`).toBeTruthy();
  return m![1];
}
const DEFAULT_JSON_LIMIT = limitFromSource("DEFAULT_JSON_LIMIT");
const LARGE_JSON_LIMIT = limitFromSource("LARGE_JSON_LIMIT");
const LARGE_JSON_ROUTES = (() => {
  const m = appSource.match(/LARGE_JSON_ROUTES: readonly string\[\] = \[([^\]]*)\]/);
  expect(m, "LARGE_JSON_ROUTES could not be read from app.ts").toBeTruthy();
  return m![1]
    .split(",")
    .map((s) => s.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
})();

const servers: Server[] = [];

afterEach(() => {
  while (servers.length) servers.pop()?.close();
});

function buildApp(opts: { withHandler: boolean }) {
  const app = express();
  app.use([...LARGE_JSON_ROUTES], express.json({ limit: LARGE_JSON_LIMIT }));
  app.use(express.json({ limit: DEFAULT_JSON_LIMIT }));
  app.post("/api/echo", (req, res) => res.json({ ok: true, keys: Object.keys(req.body ?? {}) }));
  app.post("/api/kyc/tier1", (req, res) => res.json({ ok: true, size: JSON.stringify(req.body).length }));
  app.post("/api/throw", () => {
    throw new Error("ECONNREFUSED 10.0.0.4:5432 — internal detail nobody outside may see");
  });
  if (opts.withHandler) app.use(terminalErrorHandler);
  return app;
}

async function post(
  app: express.Express,
  path: string,
  body: string,
  headers: Record<string, string> = { "content-type": "application/json" },
) {
  const server = app.listen(0);
  servers.push(server);
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers, body });
  return { status: res.status, contentType: res.headers.get("content-type") ?? "", text: await res.text() };
}

const OVERSIZED = JSON.stringify({ pad: "x".repeat(700 * 1024) });

const looksLikeStack = (s: string) => /\bat \S+ \(/.test(s) || s.includes("/node_modules/");

describe("an oversized body is refused as JSON, with no stack, whatever NODE_ENV says", () => {
  const leakyEnvs = ["development", "production ", "", "Production"];

  it.each(leakyEnvs)("NODE_ENV=%j — 413 JSON, no stack", async (env) => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = env;
    try {
      const res = await post(buildApp({ withHandler: true }), "/api/echo", OVERSIZED);

      expect(res.status).toBe(413);
      expect(res.contentType).toContain("application/json");
      expect(looksLikeStack(res.text)).toBe(false);
      expect(res.text).not.toContain("PayloadTooLargeError");
      expect(res.text).not.toContain("<!DOCTYPE html>");

      const body = JSON.parse(res.text);
      expect(body.code).toBe("PAYLOAD_TOO_LARGE");
      expect(body.message).toMatch(/too large/i);
      expect(body).not.toHaveProperty("stack");
    } finally {
      process.env.NODE_ENV = previous;
    }
  });

  it("without the handler, the same request leaks a stack — the negative control", async () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "development";
    try {
      const res = await post(buildApp({ withHandler: false }), "/api/echo", OVERSIZED);

      expect(res.status).toBe(413);
      expect(res.contentType).toContain("text/html");
      expect(looksLikeStack(res.text)).toBe(true);
      expect(res.text).toContain("PayloadTooLargeError");
    } finally {
      process.env.NODE_ENV = previous;
    }
  });
});

describe("the limits themselves still behave", () => {
  it("accepts a body under the default limit", async () => {
    const res = await post(
      buildApp({ withHandler: true }),
      "/api/echo",
      JSON.stringify({ note: "x".repeat(1024) }),
    );

    expect(res.status).toBe(200);
    expect(JSON.parse(res.text)).toMatchObject({ ok: true, keys: ["note"] });
  });

  it("still accepts a base64 selfie on the exempt KYC route", async () => {
    const selfie = JSON.stringify({ image: "A".repeat(2 * 1024 * 1024) });
    const res = await post(buildApp({ withHandler: true }), "/api/kyc/tier1", selfie);

    expect(res.status).toBe(200);
    expect(JSON.parse(res.text).ok).toBe(true);
  });

  it("refuses an oversized body even on the exempt route", async () => {
    const huge = JSON.stringify({ image: "A".repeat(9 * 1024 * 1024) });
    const res = await post(buildApp({ withHandler: true }), "/api/kyc/tier1", huge);

    expect(res.status).toBe(413);
    expect(JSON.parse(res.text).code).toBe("PAYLOAD_TOO_LARGE");
  });
});

describe("other pre-handler rejections", () => {
  it("answers malformed JSON with 400 and a code, not a parser message", async () => {
    const res = await post(buildApp({ withHandler: true }), "/api/echo", "{\"a\": ");

    expect(res.status).toBe(400);
    expect(res.contentType).toContain("application/json");
    const body = JSON.parse(res.text);
    expect(body.code).toBe("MALFORMED_JSON");
    expect(res.text).not.toMatch(/Unexpected end of JSON|position \d+/);
    expect(looksLikeStack(res.text)).toBe(false);
  });

  const mapped: Array<[string, number, string]> = [
    ["entity.too.large", 413, "PAYLOAD_TOO_LARGE"],
    ["entity.parse.failed", 400, "MALFORMED_JSON"],
    ["entity.verify.failed", 400, "MALFORMED_REQUEST"],
    ["encoding.unsupported", 415, "UNSUPPORTED_ENCODING"],
    ["charset.unsupported", 415, "UNSUPPORTED_CHARSET"],
    ["request.aborted", 400, "REQUEST_ABORTED"],
    ["request.size.invalid", 400, "CONTENT_LENGTH_MISMATCH"],
  ];

  it.each(mapped)("a %s error becomes %i %s, with no message echoed", (type, status, code) => {
    const err: any = new Error("raw parser detail naming /srv/app/node_modules internals");
    err.type = type;
    err.status = 400;

    const sent: { status?: number; body?: any } = {};
    const res: any = {
      headersSent: false,
      status(s: number) {
        sent.status = s;
        return this;
      },
      json(b: any) {
        sent.body = b;
        return this;
      },
    };

    terminalErrorHandler(err, {}, res, () => {
      throw new Error("next() must not be called when the error is recognised");
    });

    expect(sent.status).toBe(status);
    expect(sent.body.code).toBe(code);
    expect(JSON.stringify(sent.body)).not.toContain("node_modules");
    expect(JSON.stringify(sent.body)).not.toContain("raw parser detail");
  });

  it("maps a multer upload limit to 413 rather than a 500", () => {
    const err: any = new Error("File too large");
    err.code = "LIMIT_FILE_SIZE";

    const sent: { status?: number; body?: any } = {};
    const res: any = {
      headersSent: false,
      status(s: number) { sent.status = s; return this; },
      json(b: any) { sent.body = b; return this; },
    };

    terminalErrorHandler(err, {}, res, () => {
      throw new Error("next() must not be called");
    });

    expect(sent.status).toBe(413);
    expect(sent.body.code).toBe("PAYLOAD_TOO_LARGE");
  });

  it("delegates to Express once the headers are already out", () => {
    let delegated: unknown = null;
    const err = new Error("failed mid-stream");
    const res: any = {
      headersSent: true,
      status() { throw new Error("must not write a status after headers are sent"); },
      json() { throw new Error("must not write a body after headers are sent"); },
    };

    terminalErrorHandler(err, {}, res, (e) => { delegated = e; });

    expect(delegated).toBe(err);
  });

  it("turns a genuine throw into a generic 500 that names nothing", async () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "development";
    try {
      const res = await post(buildApp({ withHandler: true }), "/api/throw", "{}");

      expect(res.status).toBe(500);
      expect(res.contentType).toContain("application/json");
      expect(res.text).not.toContain("10.0.0.4");
      expect(res.text).not.toContain("ECONNREFUSED");
      expect(res.text).not.toContain("nobody outside may see");
      expect(looksLikeStack(res.text)).toBe(false);
      expect(JSON.parse(res.text).message).toMatch(/Something went wrong on our side/);
    } finally {
      process.env.NODE_ENV = previous;
    }
  });
});

describe("the handler is wired in, and wired in last", () => {
  it("app.ts registers it after serveStatic so nothing sits behind it", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const app = fs
      .readFileSync(path.join(__dirname, "..", "app.ts"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");

    const mounted = app.indexOf("app.use(terminalErrorHandler)");
    expect(mounted, "terminalErrorHandler is not mounted in app.ts").toBeGreaterThan(-1);

    expect(mounted).toBeGreaterThan(app.indexOf("serveStatic(app)"));
    expect(mounted).toBeGreaterThan(app.indexOf('app.use("/api", (_req, res)'));
  });

  it("takes four arguments, or Express treats it as ordinary middleware", () => {
    expect(terminalErrorHandler.length).toBe(4);
  });
});
