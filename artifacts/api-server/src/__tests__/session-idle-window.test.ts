import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { clientKindFromHeaders, idleWindowFor, inactivityCheck } = await import("../security.js");
const { ABSOLUTE_SESSION_LIFETIME_MS } = await import("../sessionLifetime.js");

const SRC = path.resolve(__dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

const DAY = 24 * 60 * 60 * 1000;

describe("telling the native app apart from a browser", () => {
  it("recognises the header the app sends", () => {
    expect(clientKindFromHeaders({ "x-pulse-client": "mobile-android" } as any)).toBe("mobile");
    expect(clientKindFromHeaders({ "x-pulse-client": "mobile-ios" } as any)).toBe("mobile");
    expect(clientKindFromHeaders({ "x-pulse-client": "Mobile-iOS" } as any)).toBe("mobile");
  });

  it("treats anything else as a browser, including a missing header", () => {
    expect(clientKindFromHeaders({} as any)).toBe("web");
    expect(clientKindFromHeaders({ "x-pulse-client": "" } as any)).toBe("web");
    expect(clientKindFromHeaders({ "x-pulse-client": "web" } as any)).toBe("web");
    expect(clientKindFromHeaders({ "x-pulse-client": "curl/8.4" } as any)).toBe("web");
    expect(clientKindFromHeaders({ "x-pulse-client": "not-mobile-really" } as any)).toBe("web");
  });

  it("survives a repeated header without throwing", () => {
    expect(clientKindFromHeaders({ "x-pulse-client": ["mobile-ios", "web"] } as any)).toBe("mobile");
  });
});

describe("the idle window", () => {
  it("keeps 24 hours for the browser", () => {
    expect(idleWindowFor("web")).toBe(DAY);
  });

  it("gives a device-bound session the full 30 days", () => {
    expect(idleWindowFor("mobile")).toBe(30 * DAY);
  });

  it("never exceeds the absolute session lifetime", () => {
    expect(idleWindowFor("mobile")).toBeLessThanOrEqual(ABSOLUTE_SESSION_LIFETIME_MS);
    expect(idleWindowFor("web")).toBeLessThanOrEqual(ABSOLUTE_SESSION_LIFETIME_MS);
  });

  it("is longer on mobile than on web, which is the whole point", () => {
    expect(idleWindowFor("mobile")).toBeGreaterThan(idleWindowFor("web"));
  });
});

describe("the middleware applies the window it recorded, not the one requested", () => {
  const runMiddleware = (session: any, headers: Record<string, unknown> = {}) => {
    let nexted = false;
    let status: number | null = null;
    let body: any = null;
    const req: any = { session, headers };
    const res: any = {
      status(code: number) {
        status = code;
        return res;
      },
      json(payload: any) {
        body = payload;
        return res;
      },
      clearCookie() {},
    };
    inactivityCheck(req, res, () => {
      nexted = true;
    });
    return { nexted, status, body, session };
  };

  const sessionStub = (over: any = {}) => ({
    userId: "user-1",
    destroy(cb: () => void) {
      cb();
    },
    ...over,
  });

  it("ignores an unauthenticated request", () => {
    const { nexted } = runMiddleware({ destroy() {} });
    expect(nexted).toBe(true);
  });

  it("stamps the client kind on the first authenticated request", () => {
    const session = sessionStub();
    runMiddleware(session, { "x-pulse-client": "mobile-android" });
    expect((session as any).clientKind).toBe("mobile");
  });

  it("does NOT let a later header change it", () => {
    const session = sessionStub({ clientKind: "web" });
    runMiddleware(session, { "x-pulse-client": "mobile-ios" });
    expect((session as any).clientKind).toBe("web");
  });

  it("expires a browser session idle for more than a day", () => {
    const session = sessionStub({ clientKind: "web", lastUserActivity: Date.now() - (DAY + 60_000) });
    const { nexted, status, body } = runMiddleware(session);
    expect(nexted).toBe(false);
    expect(status).toBe(401);
    expect(body?.code).toBe("SESSION_IDLE_EXPIRED");
  });

  it("keeps a mobile session alive across the same gap", () => {
    const session = sessionStub({ clientKind: "mobile", lastUserActivity: Date.now() - (DAY + 60_000) });
    const { nexted, status } = runMiddleware(session);
    expect(nexted).toBe(true);
    expect(status).toBeNull();
  });

  it("keeps a mobile session alive for weeks of not opening the app", () => {
    const session = sessionStub({ clientKind: "mobile", lastUserActivity: Date.now() - 20 * DAY });
    expect(runMiddleware(session).nexted).toBe(true);
  });

  it("still expires a mobile session past its own window", () => {
    const session = sessionStub({ clientKind: "mobile", lastUserActivity: Date.now() - 31 * DAY });
    const { nexted, body } = runMiddleware(session);
    expect(nexted).toBe(false);
    expect(body?.code).toBe("SESSION_IDLE_EXPIRED");
  });

  it("preserves the previous activity time for the step-up check", () => {
    const last = Date.now() - 10 * 60_000;
    const session = sessionStub({ clientKind: "mobile", lastUserActivity: last });
    runMiddleware(session);
    expect((session as any).previousActivityAt).toBe(last);
    expect((session as any).lastUserActivity).toBeGreaterThan(last);
  });
});

describe("the cookie outlives the idle window it is paired with", () => {
  it("no longer expires the cookie a week in", () => {
    const src = read("integrations/auth/oidcAuth.ts");
    expect(src).toContain("const sessionTtl = 30 * 24 * 60 * 60 * 1000;");
    expect(src).not.toContain("const sessionTtl = 7 * 24 * 60 * 60 * 1000;");
  });

  it("keeps rolling renewal, so an active customer is never interrupted", () => {
    const src = read("integrations/auth/oidcAuth.ts");
    expect(src).toContain("rolling: true");
  });

  it("leaves the absolute cap as the outer boundary", () => {
    expect(ABSOLUTE_SESSION_LIFETIME_MS).toBe(30 * DAY);
  });
});

describe("the app identifies itself", () => {
  it("sends the client header on every request", () => {
    const mobileApi = fs.readFileSync(
      path.resolve(__dirname, "../../../pulsepay-mobile/lib/api.ts"),
      "utf8",
    );
    expect(mobileApi).toContain("X-Pulse-Client");
    expect(mobileApi).toContain("`mobile-${Platform.OS}`");
  });
});
