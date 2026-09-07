/**
 * A 500 must not describe the inside of the system, and CORS must not trust a
 * hosting platform's wildcard.
 *
 * ## 171 handlers let the exception write the response body
 *
 *     res.status(500).json({ message: e.message })
 *
 * with `e` an un-narrowed `any`. Whatever threw got to answer the customer:
 *
 *   - Postgres errors carry the table, column and constraint names plus a fragment
 *     of the failing statement — a schema map, handed out one 500 at a time.
 *   - Provider errors routinely echo the request that caused them. On the KYC route
 *     that meant the customer's own BVN, date of birth and phone came back over
 *     HTTP.
 *   - Anything throwing a bare Error could return internal paths.
 *
 * Dozens of those sites also never logged, so the only record of a failure was the
 * response the customer had already closed.
 *
 * The split now follows the status code, which is where it belongs: a 4xx says what
 * is wrong, a 5xx says only that something is. The handlers that classify before
 * answering — `respondToDebitFailure`, and the
 * `e.message?.startsWith("Insufficient") ? 400 : 500` pattern — are untouched and
 * still return their own wording.
 *
 * ## CORS allowed any free subdomain on two hosting platforms
 *
 * Behind `ALLOW_DEV_CORS`, the allowlist also accepted
 * `https://<anything>.vercel.app` and anything ending `.replit.dev`. With
 * `Access-Control-Allow-Credentials: true` and production cookies at
 * `SameSite=None`, that is full credentialed read access for whoever registers a
 * free subdomain — and the `.replit.dev` test was an unanchored `endsWith`, so it
 * did not even require a subdomain boundary. The only thing standing in the way was
 * nobody ever setting one environment variable.
 */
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

/** A minimal Express-ish response. */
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
    // None of the interesting parts reach the caller.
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
        // `status` is computed, and its 4xx branch is legitimate — the guard above
        // it diverts 500 to internalError, so the line itself is only reached for a
        // classified 4xx.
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
    // These are deliberate: they decide the status from the error first, so their
    // message is a business message and not an accident.
    expect(routes).toContain('e.message?.startsWith("Insufficient") ? 400 : 500');
    expect(routes).toContain("respondToDebitFailure(res, err,");
  });

  it("diverts the 500 branch of every computed-status handler", () => {
    // `status = <classified> ? 400 : 500` then `res.status(status).json({ message:
    // e.message })` still returned the raw message whenever the classification
    // fell through to 500.
    const guards = routes.match(/if \(status === 500\) \{ internalError\(res, (?:e|err), /g) ?? [];
    expect(guards.length).toBeGreaterThanOrEqual(7);
  });

  it("stops answering a provider failure with the provider's own words", () => {
    // 502/503 are not classifications of the customer's request; they are us
    // reporting that somebody else broke, and the provider's text is not ours to
    // forward.
    for (const line of routes.split("\n")) {
      if (!/res\.status\(50[23]\)/.test(line)) continue;
      expect(/message:\s*(?:e|err)\??\.message/.test(line), line.trim().slice(0, 110)).toBe(false);
    }
  });

  it("preserves each route's own customer-facing wording", () => {
    // The rewrite carried the existing fallback text across rather than replacing
    // every message with one generic sentence.
    expect(routes).toContain('internalError(res, err, "Failed to update role")');
    expect(routes).toContain('internalError(res, e, "Upload failed")');
    // And the catch variable is whatever that handler actually bound, not a
    // hardcoded `e` that would be a compile error in a `catch (err)` block.
    expect(routes).toContain("internalError(res, err, ");
    expect(routes).toContain("internalError(res, e, ");
  });

  it("keeps respondToDebitFailure's 4xx classification intact", () => {
    const at = routes.indexOf("const respondToDebitFailure");
    const body = routes.slice(at, routes.indexOf("\n  };", at));
    // LimitExceededError and "Insufficient" still produce a 400 with their own
    // message; only the unclassified tail changed.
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
    // HTTPS-only, rejects path smuggling, and refuses any suffix less specific
    // than a registrable domain.
    expect(app).toContain("matchesAllowedSuffix");
    expect(app).toContain("isSpecificEnoughSuffix");
  });

  it("no longer advertises the wildcards in its boot log", () => {
    expect(app).not.toContain("(+ localhost, *.vercel.app, *.replit.dev)");
  });
});

describe("the raw body is captured for every parser a provider might use", () => {
  it("hooks urlencoded as well as json", () => {
    // The card issuer and Resend sign the exact bytes; `verify` is the only hook that sees
    // them. Without it on urlencoded, a form-encoded delivery left rawBody
    // undefined, which turns HMAC verification into a 500 rather than a 401 — and
    // would fail OPEN for any verifier that read a missing body as "nothing to
    // check".
    /*
     * The capture moved into a shared `captureRawBody` helper when the JSON body limit was
     * split (small by default, large only for the base64-selfie route) — there are now THREE
     * parsers, and repeating the assignment three times is how one of them ends up without it.
     *
     * So the property is checked in two halves rather than by looking for the literal
     * assignment inside each parser: the helper really does assign `req.rawBody`, and every
     * parser really does use the helper. That is strictly stronger than the previous
     * substring-within-200-characters check, which would also have passed if a fourth parser
     * were added with no verify hook at all.
     */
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
