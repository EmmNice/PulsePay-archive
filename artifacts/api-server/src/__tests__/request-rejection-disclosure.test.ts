/**
 * A rejected request must not describe the inside of the system.
 *
 * ## What was wrong
 *
 * There was no error-handling middleware in the application at all. Anything that
 * reached `next(err)` — rather than being caught by a route's own `try/catch` — fell
 * through to Express's built-in `finalhandler`. The body-size limits are exactly that
 * kind of failure: `express.json({ limit })` rejects an oversized body from
 * middleware, before any route runs, so nothing could catch it.
 *
 * `finalhandler` puts `err.stack` in the response body whenever Express believes it is
 * not in production, and Express decides that by comparing `NODE_ENV` against the
 * literal `"production"` WITHOUT trimming. Measured against this app before the fix:
 *
 *     NODE_ENV="development"  → 413 text/html, full stack, absolute paths
 *     NODE_ENV="production "  → 413 text/html, full stack, absolute paths
 *     NODE_ENV="production"   → 413 text/html, "Payload Too Large"
 *
 * The middle line is why this was a real finding and not a theoretical one:
 * `readiness.ts` carries a `nodeEnvHasStrayWhitespace` check precisely because this
 * deployment has run with `"production "`. A control whose correctness depends on an
 * environment variable being byte-exact is a control that has already been observed
 * failing. The leaked stack names the dependency tree and the container's absolute
 * paths — the map of the inside of the system that `internalError` exists to withhold
 * — and it was reachable by posting a large body to any endpoint.
 *
 * ## What these tests do
 *
 * They stand up a real Express app with the SAME parser configuration the application
 * uses and post real oversized and malformed bodies over a real socket. The property
 * under test is what crosses the wire, so asserting it against a mocked `res` would be
 * asserting the mock. `NODE_ENV` is set to the leaky values on purpose: the handler has
 * to hold regardless of it, which is the whole point of not depending on it.
 */

import { describe, it, expect, afterEach } from "vitest";
import express from "express";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

const { terminalErrorHandler } = await import("../http-errors");

/*
 * The limits are read out of app.ts's SOURCE rather than imported from it.
 *
 * Importing `app.ts` runs the module: it constructs the database pool and kicks off the
 * boot IIFE with every migration in it. Hard-coding the numbers here instead would let
 * the test drift from production silently — a tightened limit would keep passing against
 * the old value. `security-hardening-batch2.test.ts` reads them the same way for the
 * same reason, so this test exercises the real configuration.
 */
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

/**
 * An app mirroring the production middleware order: the large-body parser for the
 * exempt routes first, then the default parser, then a route, then the handler last.
 */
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

/** A JSON body comfortably over the 512kb default limit. */
const OVERSIZED = JSON.stringify({ pad: "x".repeat(700 * 1024) });

/** Matches a V8 stack frame, and the absolute paths a leak would carry. */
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
      // Wording a customer can act on, naming no internals.
      expect(body.message).toMatch(/too large/i);
      expect(body).not.toHaveProperty("stack");
    } finally {
      process.env.NODE_ENV = previous;
    }
  });

  it("without the handler, the same request leaks a stack — the negative control", async () => {
    /*
     * The reason this test exists rather than just the one above: an assertion that
     * something is absent proves nothing unless it would have been present. This pins
     * that the handler is what removes the stack, so deleting the `app.use` would fail
     * the suite rather than quietly restoring the leak.
     */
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
    /*
     * The exemption exists because `/api/kyc/tier1` carries the liveness selfie as
     * base64, which inflates by 4/3 — ~4 MB for a 3 MB image. If the ordering of the
     * two parsers ever flipped, the default 512kb parser would consume the request
     * first and this would 413: body-parser sets `req._body` once it has parsed, and
     * later parsers skip an already-parsed request.
     */
    const selfie = JSON.stringify({ image: "A".repeat(2 * 1024 * 1024) });
    const res = await post(buildApp({ withHandler: true }), "/api/kyc/tier1", selfie);

    expect(res.status).toBe(200);
    expect(JSON.parse(res.text).ok).toBe(true);
  });

  it("refuses an oversized body even on the exempt route", async () => {
    // Exempt is not unlimited — 6mb, so a 9 MB body is still refused.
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
    // body-parser's own words name the position and a fragment of the input.
    expect(res.text).not.toMatch(/Unexpected end of JSON|position \d+/);
    expect(looksLikeStack(res.text)).toBe(false);
  });

  /*
   * The remaining body-parser rejection types, driven directly.
   *
   * `entity.too.large` and `entity.parse.failed` are provoked end-to-end above, because
   * those are the two a real client actually hits. The rest are mapped defensively and
   * are awkward to provoke over a socket — whether a given body-parser version raises
   * `charset.unsupported` or simply declines to parse is a detail of that library, and a
   * test that depended on it would be testing body-parser rather than this handler.
   *
   * So they are asserted at the seam that matters: given an error carrying that `type`,
   * the handler answers a specific status and code and never echoes the message. Driving
   * the function directly is the honest way to state that, rather than implying an
   * end-to-end path that does not exist.
   */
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
    /*
     * Multer reports size limits with a `code`, not a `type`, so a document upload that
     * was too large fell through to the generic branch and became a 500 — telling the
     * customer something broke rather than that their file was too big.
     */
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
    /*
     * Writing a second status would throw, and a JSON body appended to a
     * partially-streamed response would corrupt it. The only correct move is to hand
     * back so Express destroys the connection — and the failure must still be logged.
     */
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
    /*
     * A synchronous throw in a handler reaches the terminal handler too, and must be
     * treated as `internalError` does: logged in full, answered with nothing. The
     * planted message carries an internal IP and a Postgres port precisely so its
     * absence from the body is meaningful.
     */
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

    /*
     * Error-handling middleware is reached via next(err) regardless of position, but
     * registering it after every route and after the static handler is what keeps that
     * true as routes are added — and it must come after the `/api` 404 catch-all, or an
     * unknown API path would be answered by the error handler instead.
     */
    expect(mounted).toBeGreaterThan(app.indexOf("serveStatic(app)"));
    expect(mounted).toBeGreaterThan(app.indexOf('app.use("/api", (_req, res)'));
  });

  it("takes four arguments, or Express treats it as ordinary middleware", () => {
    /*
     * The classic silent failure: a 3-argument function is registered happily and never
     * invoked for an error, so the leak returns with no visible change.
     */
    expect(terminalErrorHandler.length).toBe(4);
  });
});
