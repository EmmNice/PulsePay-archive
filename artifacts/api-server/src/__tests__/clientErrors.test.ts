import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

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
    const report = sanitiseClientError({ kind: "something_new", stack: "at foo (bar.js:1:1)" });
    expect(report.kind).toBe("render");
    expect(report.details).toContain("at foo");
  });

  it("survives a body that is not an object at all", () => {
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
    expect(sanitiseClientError({ build: "c194719" }).details).toContain("build=c194719");
    expect(sanitiseClientError({ build: "1234567" }).details).toContain("build=1234567");
  });

  it("accepts the local and unknown build markers", () => {
    expect(sanitiseClientError({ build: "dev" }).details).toContain("build=dev");
    expect(sanitiseClientError({ build: "unknown" }).details).toContain("build=unknown");
  });

  it("drops a build value that is not a build id, so the field cannot smuggle text", () => {
    const report = sanitiseClientError({ build: "Bearer sk_live_zzz account 0123456789" });
    expect(report.details).toContain("build=?");
    expect(report.details).not.toContain("0123456789");
    expect(report.details).not.toContain("sk_live_zzz");
  });

  it("does not invent a reference when the client sent none", () => {
    expect(sanitiseClientError({}).ref).toBeNull();
  });
});

describe("the reporting endpoint cannot become an alerting problem", () => {
  const src = (f: string) => readFileSync(join(__dirname, "..", f), "utf8");

  it("records client errors at low severity, so no email is ever sent", () => {
    expect(SEVERITY_MAP.client_error).toBe("low");
  });

  it("also names client_error in NEVER_EMAIL, so an explicit severity cannot bypass that", () => {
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
    expect(routeSrc).toMatch(/app\.post\(\s*"\/api\/client-error",\s*clientErrorLimiter/);
  });

  it("answers before it records, so a crashed browser never waits on our database", () => {
    const routeSrc = src("clientErrors.ts");
    const handler = routeSrc.slice(routeSrc.indexOf("registerClientErrorRoute"));
    const respond = handler.indexOf("res.status(204)");
    const record = handler.indexOf("await logSecurityEvent");
    expect(respond).toBeGreaterThan(-1);
    expect(record).toBeGreaterThan(respond);
  });

  it("is registered above the /api catch-all, or every report would 404", () => {
    const app = src("app.ts");
    const registered = app.indexOf("registerClientErrorRoute(app)");
    const catchAll = app.indexOf('app.use("/api", (_req, res)');
    expect(registered).toBeGreaterThan(-1);
    expect(catchAll).toBeGreaterThan(-1);
    expect(registered).toBeLessThan(catchAll);
  });
});

describe("the sanitiser cannot be used to stall the server", () => {
  it("costs the same for 2MB as for 200KB", () => {
    const time = (n: number) => {
      const t = process.hrtime.bigint();
      sanitiseClientError({ stack: "x".repeat(n) });
      return Number(process.hrtime.bigint() - t) / 1e6;
    };
    time(1_000);
    const small = time(200_000);
    const huge = time(2_000_000);
    expect(huge).toBeLessThan(Math.max(small * 4, 250));
  });

  it("handles a hostile payload well inside any request timeout", () => {
    const t = process.hrtime.bigint();
    sanitiseClientError({ stack: "x".repeat(2_000_000), message: "y".repeat(500_000) });
    const ms = Number(process.hrtime.bigint() - t) / 1e6;
    expect(ms).toBeLessThan(1_000);
  });

  it("still redacts a secret that survives the input cut", () => {
    const report = sanitiseClientError({
      stack: "at handler (https://pulsepay.com.ng/x?token=abc123secret)\n" + "z".repeat(500_000),
    });
    expect(report.details).toContain("[redacted]");
    expect(report.details).not.toContain("abc123secret");
  });

  it("marks a payload as truncated even when it scrubs down under the cap", () => {
    const report = sanitiseClientError({ stack: "1".repeat(2_000_000) });
    expect(report.details).toContain("[truncated]");
  });
});
