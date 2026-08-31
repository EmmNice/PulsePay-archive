/**
 * server/__tests__/clientErrors.test.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Browser crash reports: what gets recorded, and what must never be.
 *
 * ## What these tests are actually protecting
 *
 * `POST /api/client-error` is an unauthenticated endpoint whose entire payload is written
 * by a client we do not control, into an append-only table we keep. That combination has
 * exactly two failure modes worth engineering against, and they pull in opposite
 * directions:
 *
 *   1. **It records a secret.** Stacks and component stacks routinely carry the failing
 *      page's full URL, and on this product a URL can contain a transaction reference, an
 *      account number or a one-time token. A crash report is useful; it is not useful
 *      enough to justify copying a customer's bearer token into permanent storage.
 *
 *   2. **It becomes the incident.** An open write endpoint with no caps can be used to grow
 *      the event table, and — if it could reach the alert channel — to spend the email
 *      quota that a genuine security alert needs. That quota has already been exhausted
 *      once on this deployment by a different recurring alert, so this is not theoretical.
 *
 * The redaction tests below therefore use realistic Nigerian banking payloads rather than
 * generic strings: a 10-digit NUBAN, a BVN, a card PAN, a JWT. If any of those survive
 * `scrubClientText`, the endpoint is a liability rather than a diagnostic tool.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/*
 * Set before the module graph is pulled in, and therefore imported dynamically below.
 *
 * `clientErrors.ts` imports the rate limiter it registers, which reaches `rateLimitStore`
 * and then `db` — and `dbConfig` throws at import time when no connection string is set.
 * Nothing here touches a database; this is only about satisfying that import-time check.
 * A static `import` would be hoisted above this assignment and would throw.
 */
process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { sanitiseClientError, scrubClientText } = await import("../clientErrors");
const { SEVERITY_MAP } = await import("../securityTelemetry");

describe("scrubClientText removes what must not be stored", () => {
  it("redacts a query string, where references and one-time codes live", () => {
    const out = scrubClientText(
      "at Component (https://pulsepay.com.ng/receipt?ref=PP12345&token=abc123)",
    );
    expect(out).not.toContain("PP12345");
    expect(out).not.toContain("abc123");
    // The useful part — which module, which origin — survives.
    expect(out).toContain("pulsepay.com.ng/receipt");
  });

  it("redacts a URL fragment as well as a query string", () => {
    const out = scrubClientText("https://pulsepay.com.ng/reset#token=secretvalue");
    expect(out).not.toContain("secretvalue");
  });

  it("redacts email addresses", () => {
    const out = scrubClientText("failed for customer.name+tag@example.com while rendering");
    expect(out).not.toContain("customer.name+tag@example.com");
    expect(out).toContain("[email]");
  });

  it("redacts a JWT-shaped string", () => {
    const jwt =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const out = scrubClientText(`Authorization header was ${jwt}`);
    expect(out).not.toContain(jwt);
  });

  it("redacts a Bearer credential", () => {
    const out = scrubClientText("headers: { Authorization: Bearer sk_live_abcdEFGH1234 }");
    expect(out).not.toContain("sk_live_abcdEFGH1234");
  });

  it("redacts a 10-digit NUBAN account number", () => {
    const out = scrubClientText("could not render account 0123456789 for this customer");
    expect(out).not.toContain("0123456789");
    expect(out).toContain("[number]");
  });

  it("redacts an 11-digit BVN", () => {
    expect(scrubClientText("bvn 22123456789 rejected")).not.toContain("22123456789");
  });

  it("redacts a 16-digit card number", () => {
    expect(scrubClientText("pan 4111111111111111 declined")).not.toContain("4111111111111111");
  });

  it("keeps the line and column numbers that make a stack readable", () => {
    /*
     * The digit rule is 6+ specifically so that stack coordinates survive. If this ever
     * regresses to a shorter threshold, every stack becomes "at foo (chunk.js:[number])"
     * and the reports stop being worth collecting.
     */
    const out = scrubClientText("at renderCard (index-a1b2c3.js:1420:37)");
    expect(out).toContain("1420");
    expect(out).toContain("37");
  });
});

describe("sanitiseClientError shapes the record an operator reads", () => {
  it("keeps the kind, route, build and message", () => {
    const report = sanitiseClientError({
      kind: "render",
      route: "/cards",
      build: "c194719",
      message: "TypeError: n.createdAt is undefined",
    });
    expect(report.kind).toBe("render");
    expect(report.details).toContain("route=/cards");
    expect(report.details).toContain("build=c194719");
    expect(report.details).toContain("TypeError");
  });

  it("accepts the three declared kinds", () => {
    for (const kind of ["render", "chunk_load", "unhandled"]) {
      expect(sanitiseClientError({ kind }).kind).toBe(kind);
    }
  });

  it("falls back to render for an unknown kind rather than discarding the report", () => {
    /*
     * The stack is the part that answers the question. Refusing the whole submission over
     * an unexpected category label would throw that away to protect a field nobody
     * computes on.
     */
    const report = sanitiseClientError({ kind: "something_new", stack: "at foo (bar.js:1:1)" });
    expect(report.kind).toBe("render");
    expect(report.details).toContain("at foo");
  });

  it("survives a body that is not an object at all", () => {
    // The client is untrusted, so `null`, a string and an array all have to be handled.
    for (const body of [null, undefined, "oops", 42, []]) {
      expect(() => sanitiseClientError(body)).not.toThrow();
    }
    expect(sanitiseClientError(null).message).toBe("(no message)");
  });

  it("caps an oversized stack instead of storing it whole", () => {
    const report = sanitiseClientError({ stack: "x".repeat(50_000) });
    expect(report.details.length).toBeLessThan(6_000);
    expect(report.details).toContain("[truncated]");
  });

  it("caps a message that is trying to be a payload", () => {
    const report = sanitiseClientError({ message: "y".repeat(10_000) });
    expect(report.message.length).toBeLessThan(400);
  });

  it("scrubs the message, not only the stack", () => {
    /*
     * Worth its own test because the message is the field most likely to be *interpolated*
     * by application code — `Failed to load account 0123456789` is a plausible thing for a
     * component to throw, and it is a field a naive implementation would trust because it
     * is short.
     */
    const report = sanitiseClientError({ message: "Failed to load account 0123456789" });
    expect(report.message).not.toContain("0123456789");
  });

  it("scrubs the component stack", () => {
    const report = sanitiseClientError({
      componentStack: "at Receipt (https://pulsepay.com.ng/r?token=leakme)",
    });
    expect(report.details).not.toContain("leakme");
  });

  it("keeps a numeric-looking commit SHA intact", () => {
    /*
     * This is a regression test for a real defect found by the test above it.
     *
     * The build id was originally passed through `scrubClientText`, whose "six or more
     * digits" rule exists for account numbers and BVNs. A short git SHA is often all
     * digits — `c194719` is an actual commit on this repository — so the scrubber turned it
     * into `c[number]` and destroyed the field.
     *
     * It is the single most diagnostic field in the report: it is what distinguishes a
     * genuine bug from a customer holding a bundle we replaced. Losing it silently would
     * have removed the entire reason the field was added.
     */
    expect(sanitiseClientError({ build: "c194719" }).details).toContain("build=c194719");
    expect(sanitiseClientError({ build: "1234567" }).details).toContain("build=1234567");
  });

  it("accepts the local and unknown build markers", () => {
    expect(sanitiseClientError({ build: "dev" }).details).toContain("build=dev");
    expect(sanitiseClientError({ build: "unknown" }).details).toContain("build=unknown");
  });

  it("drops a build value that is not a build id, so the field cannot smuggle text", () => {
    /*
     * The build field is whitelisted rather than scrubbed, which would be a hole if the
     * whitelist were loose: anything accepted here bypasses the redaction that every other
     * field goes through.
     */
    const report = sanitiseClientError({ build: "Bearer sk_live_zzz account 0123456789" });
    expect(report.details).toContain("build=?");
    expect(report.details).not.toContain("0123456789");
    expect(report.details).not.toContain("sk_live_zzz");
  });

  it("does not invent a reference when the client sent none", () => {
    /*
     * The reference exists so the customer can quote what is on their screen. Generating
     * one here would produce a code that appears in our records and nowhere the customer
     * can see, which is worse than having none.
     */
    expect(sanitiseClientError({}).ref).toBeNull();
  });
});

describe("the reporting endpoint cannot become an alerting problem", () => {
  const src = (f: string) => readFileSync(join(__dirname, "..", f), "utf8");

  it("records client errors at low severity, so no email is ever sent", () => {
    /*
     * `sendCriticalAlert` is only reached for critical and high. This is the first of two
     * independent guarantees, and it is the one that does the work in practice.
     */
    expect(SEVERITY_MAP.client_error).toBe("low");
  });

  it("also names client_error in NEVER_EMAIL, so an explicit severity cannot bypass that", () => {
    /*
     * The second guarantee. `logSecurityEvent` accepts a caller-supplied severity, so
     * severity alone is a convention rather than a rule. This makes it a rule.
     */
    const telemetry = src("securityTelemetry.ts");
    const neverEmail = telemetry.slice(
      telemetry.indexOf("const NEVER_EMAIL"),
      telemetry.indexOf("async function sendCriticalAlert"),
    );
    expect(neverEmail).toContain('"client_error"');
  });

  it("is rate limited on its own, not only by the general API limiter", () => {
    const routeSrc = src("clientErrors.ts");
    expect(routeSrc).toContain("clientErrorLimiter");
    // Registered as middleware on the route, not merely imported.
    expect(routeSrc).toMatch(/app\.post\(\s*"\/api\/client-error",\s*clientErrorLimiter/);
  });

  it("answers before it records, so a crashed browser never waits on our database", () => {
    /*
     * Scoped to the handler. Searching the whole file found the `logSecurityEvent` *import*
     * at the top and concluded the order was wrong — the assertion has to look at the call.
     */
    const routeSrc = src("clientErrors.ts");
    const handler = routeSrc.slice(routeSrc.indexOf("registerClientErrorRoute"));
    const respond = handler.indexOf("res.status(204)");
    const record = handler.indexOf("await logSecurityEvent");
    expect(respond).toBeGreaterThan(-1);
    expect(record).toBeGreaterThan(respond);
  });

  it("is registered above the /api catch-all, or every report would 404", () => {
    /*
     * The app installs a catch-all that answers any unmatched /api path with 404. A
     * reporting endpoint behind it is indistinguishable from no reporting endpoint — and
     * that failure is silent on both sides, because the client deliberately ignores the
     * response.
     */
    const app = src("app.ts");
    const registered = app.indexOf("registerClientErrorRoute(app)");
    const catchAll = app.indexOf('app.use("/api", (_req, res)');
    expect(registered).toBeGreaterThan(-1);
    expect(catchAll).toBeGreaterThan(-1);
    expect(registered).toBeLessThan(catchAll);
  });
});
