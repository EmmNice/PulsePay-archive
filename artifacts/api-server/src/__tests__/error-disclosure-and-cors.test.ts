import fs from "fs";
import path from "path";

import { describe, it, expect, vi } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { internalError, GENERIC_INTERNAL_MESSAGE } = await import("../http-errors.js");

const SRC = path.resolve(__dirname, "..");
const read = (rel: string) =>
  fs
    .readFileSync(path.join(SRC, rel), "utf8")
    .replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "")
    .replace(/^[ \t]*\/\/.*$/gm, "");

const routes = read("routes/routes.ts");
const app = read("app.ts");

function fakeRes() {
  const out: any = { statusCode: 0, body: undefined, headersSent: false };
  out.status = (c: number) => {
    out.statusCode = c;
    return out;
  };
  out.json = (b: unknown) => {
    out.body = b;
    return out;
  };
  return out;
}

describe("internalError", () => {
  it("answers with our sentence, never the exception's", () => {
    const res = fakeRes();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const pgError: any = new Error(
      'duplicate key value violates unique constraint "users_email_unique"',
    );
    pgError.code = "23505";
    pgError.constraint = "users_email_unique";
    pgError.detail = "Key (email)=(victim@example.com) already exists.";

    internalError(res, pgError, "Could not save your details");

    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ message: "Could not save your details" });
    const serialised = JSON.stringify(res.body);
    expect(serialised).not.toContain("users_email_unique");
    expect(serialised).not.toContain("victim@example.com");
    expect(serialised).not.toContain("23505");
    vi.restoreAllMocks();
  });

  it("has a generic default for routes with nothing better to say", () => {
    const res = fakeRes();
    vi.spyOn(console, "error").mockImplementation(() => {});
    internalError(res, new Error("ECONNREFUSED 10.0.0.4:5432"));
    expect(res.body).toEqual({ message: GENERIC_INTERNAL_MESSAGE });
    expect(JSON.stringify(res.body)).not.toContain("10.0.0.4");
    vi.restoreAllMocks();
  });

  it("logs the stack and the Postgres detail, unconditionally", () => {
    const res = fakeRes();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const err: any = new Error("boom");
    err.code = "42703";
    err.constraint = "some_constraint";
    internalError(res, err, "nope", "KYC Tier1");

    const logged = spy.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(logged).toContain("[KYC Tier1]");
    expect(logged).toContain("42703");
    expect(logged).toContain("some_constraint");
    vi.restoreAllMocks();
  });

  it("does not throw on a non-Error, or after headers are sent", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = fakeRes();
    expect(() => internalError(res, "just a string")).not.toThrow();
    expect(() => internalError(res, undefined)).not.toThrow();

    const sent = fakeRes();
    sent.headersSent = true;
    internalError(sent, new Error("x"), "y");
    expect(sent.statusCode).toBe(0);
    expect(sent.body).toBeUndefined();
    vi.restoreAllMocks();
  });
});

describe("no route hands an exception message to a caller on a 500", () => {
  it("has no 5xx handing out an exception message, in any route module", () => {
    const leak = /res\.status\((?:5\d\d|status)\)\.json\(\{\s*message:\s*(?:e|err|e2|e1)\??\.message/;
    for (const rel of ["routes/routes.ts", "support/routes.ts", "onboarding.ts"]) {
      const src = read(rel);
      for (const line of src.split("\n")) {
        if (line.includes("res.status(status)")) continue;
        expect(leak.test(line), `${rel}: ${line.trim().slice(0, 110)}`).toBe(false);
      }
    }
  });

  it("routes them through the helper instead", () => {
    const calls = routes.match(/internalError\(res, /g) ?? [];
    expect(calls.length).toBeGreaterThan(150);
  });

  it("keeps the routes that CLASSIFY the error and answer 4xx", () => {
    expect(routes).toContain('e.message?.startsWith("Insufficient") ? 400 : 500');
    expect(routes).toContain("respondToDebitFailure(res, err,");
  });

  it("diverts the 500 branch of every computed-status handler", () => {
    const guards = routes.match(/if \(status === 500\) \{ internalError\(res, (?:e|err), /g) ?? [];
    expect(guards.length).toBeGreaterThanOrEqual(7);
  });

  it("stops answering a provider failure with the provider's own words", () => {
    for (const line of routes.split("\n")) {
      if (!/res\.status\(50[23]\)/.test(line)) continue;
      expect(/message:\s*(?:e|err)\??\.message/.test(line), line.trim().slice(0, 110)).toBe(false);
    }
  });

  it("preserves each route's own customer-facing wording", () => {
    expect(routes).toContain('internalError(res, err, "Failed to update role")');
    expect(routes).toContain('internalError(res, e, "Upload failed")');
    expect(routes).toContain("internalError(res, err, ");
    expect(routes).toContain("internalError(res, e, ");
  });

  it("keeps respondToDebitFailure's 4xx classification intact", () => {
    const at = routes.indexOf("const respondToDebitFailure");
    const body = routes.slice(at, routes.indexOf("\n  };", at));
    expect(body).toContain("err instanceof LimitExceededError");
    expect(body).toContain('err.message.startsWith("Insufficient")');
    expect(body).toContain("internalError(res, err, fallbackMessage)");
    expect(body).not.toContain("res.status(500).json({ message: err?.message");
  });
});

describe("CORS does not trust a hosting platform wildcard", () => {
  it("no longer allows any *.vercel.app or *.replit.dev origin", () => {
    expect(app).not.toContain("[a-z0-9-]+\\.vercel\\.app");
    expect(app).not.toContain('origin.endsWith(".replit.dev")');
  });

  it("still allows localhost, which a stranger cannot register", () => {
    expect(app).toContain("^https?:\\/\\/localhost(:\\d+)?$");
    expect(app).toContain("^https?:\\/\\/127\\.0\\.0\\.1(:\\d+)?$");
  });

  it("keeps the guarded suffix mechanism as the way to allow previews", () => {
    expect(app).toContain("matchesAllowedSuffix");
    expect(app).toContain("isSpecificEnoughSuffix");
  });

  it("no longer advertises the wildcards in its boot log", () => {
    expect(app).not.toContain("(+ localhost, *.vercel.app, *.replit.dev)");
  });
});

describe("the raw body is captured for every parser a provider might use", () => {
  it("hooks urlencoded as well as json", () => {
    expect(app, "captureRawBody must assign the raw buffer").toMatch(
      /const captureRawBody[\s\S]{0,160}req\.rawBody = buf/,
    );

    const parsers = [...app.matchAll(/express\.(json|urlencoded)\(/g)];
    expect(parsers.length, "expected the json + urlencoded parsers").toBeGreaterThanOrEqual(3);

    for (const m of parsers) {
      const slice = app.slice(m.index!, m.index! + 320);
      expect(
        slice,
        `the ${m[1]} parser at offset ${m.index} does not capture the raw body — a provider that ` +
          `signs the exact bytes cannot be verified, and a verifier reading a missing body as ` +
          `"nothing to check" would fail OPEN`,
      ).toMatch(/verify:\s*captureRawBody|req\.rawBody = buf/);
    }
  });
});
