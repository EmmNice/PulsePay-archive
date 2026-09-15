/**
 * Rate limits have to mean the same thing on every instance.
 *
 * Found by black-box probing, not by reading the code. Eight requests against a
 * limit of five returned:
 *
 *     201 201 201 201 429 201 201 201
 *
 * One instance refused and the others still had budget, because every limiter used
 * express-rate-limit's default MemoryStore — a counter in the memory of one Node
 * process. On a horizontally-scaled deployment the effective limit is
 * `max × replicas`, and every counter resets on every deploy.
 *
 * Each limiter reads as a correct, strict rule in the source, which is exactly why
 * this needed an external test to find and needs a test here to stay fixed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

/** Queries the store issued, and what the fake database answers. */
const queries: { sql: string; params: unknown[] }[] = [];
let nextRows: any[] = [];
let failNext = false;

vi.mock("../db.js", () => ({
  pool: {
    query: async (sql: string, params?: unknown[]) => {
      queries.push({ sql, params: params ?? [] });
      if (failNext) throw new Error("connection refused");
      return { rows: nextRows };
    },
  },
}));

const { sharedRateLimitStore, PostgresRateLimitStore } = await import("../rateLimitStore.js");

beforeEach(() => {
  queries.length = 0;
  nextRows = [];
  failNext = false;
});

afterEach(() => {
  vi.restoreAllMocks();
});

function storeFor(prefix = "auth", windowMs = 900_000) {
  const store = sharedRateLimitStore(prefix);
  store.init({ windowMs } as any);
  return store;
}

describe("the shared store declares itself shared", () => {
  it("reports localKeys: false", () => {
    // MemoryStore reports true — "counts here do not affect other instances".
    // express-rate-limit reads this to detect double-counting misconfiguration,
    // and it is the property that was wrong about the whole setup before.
    expect(storeFor().localKeys).toBe(false);
  });

  it("namespaces keys, so two limiters cannot pool their counters", async () => {
    nextRows = [{ hits: 1, reset_at: new Date() }];
    const auth = storeFor("auth");
    await auth.increment("1.2.3.4");
    const support = storeFor("public-support");
    await support.increment("1.2.3.4");

    const keys = queries
      .filter((q) => q.sql.includes("INSERT INTO"))
      .map((q) => q.params[0]);
    expect(keys).toContain("auth:1.2.3.4");
    expect(keys).toContain("public-support:1.2.3.4");
    // A customer hitting the login limit must not consume the signup budget.
    expect(new Set(keys).size).toBe(2);
  });
});

describe("counting", () => {
  it("increments and starts a window in ONE atomic statement", async () => {
    nextRows = [{ hits: 3, reset_at: new Date(Date.now() + 60_000) }];
    const store = storeFor();
    const result = await store.increment("1.2.3.4");

    expect(result.totalHits).toBe(3);

    const insert = queries.find((q) => q.sql.includes("INSERT INTO"))!;
    // A read-then-write would let two instances both "start" a window and lose a
    // count. ON CONFLICT DO UPDATE ... RETURNING cannot.
    expect(insert.sql).toContain("ON CONFLICT (key) DO UPDATE");
    expect(insert.sql).toContain("RETURNING hits, reset_at");
    expect(queries.filter((q) => q.sql.includes("INSERT INTO")).length).toBe(1);
  });

  it("reuses an expired row rather than needing a separate delete", async () => {
    nextRows = [{ hits: 1, reset_at: new Date(Date.now() + 60_000) }];
    const store = storeFor();
    await store.increment("1.2.3.4");
    const insert = queries.find((q) => q.sql.includes("INSERT INTO"))!;
    // The CASE resets the count when the stored window has already ended.
    expect(insert.sql).toContain("CASE WHEN");
    expect(insert.sql).toContain("reset_at < now()");
  });

  it("returns the STORED reset time, so instances agree on the window", async () => {
    const agreed = new Date(Date.now() + 123_456);
    nextRows = [{ hits: 2, reset_at: agreed }];
    const store = storeFor();
    const result = await store.increment("1.2.3.4");
    // Deriving it locally as now()+windowMs would give each instance its own
    // window end, so a client's limit would drift depending on who answered.
    expect(result.resetTime?.getTime()).toBe(agreed.getTime());
  });

  it("passes the window from the middleware options, not a hardcoded default", async () => {
    nextRows = [{ hits: 1, reset_at: new Date() }];
    const store = storeFor("admin-auth", 900_000);
    await store.increment("1.2.3.4");
    const insert = queries.find((q) => q.sql.includes("INSERT INTO"))!;
    expect(insert.params[1]).toBe("900000");
  });
});

describe("failure mode", () => {
  it("fails OPEN when the database is unreachable", async () => {
    const store = storeFor();
    failNext = true;
    const result = await store.increment("1.2.3.4");
    // Deliberate: a limiter that 500s when its store blinks would take sign-in,
    // signup and payments down for everyone. Per-ACCOUNT lockouts
    // (users.passwordAttempts, pinAttempts) are database-backed and still apply,
    // and those are the controls that protect an individual account.
    expect(result.totalHits).toBe(1);
    expect(result.resetTime).toBeInstanceOf(Date);
  });

  it("does not throw from decrement or resetKey when the store is down", async () => {
    const store = storeFor();
    failNext = true;
    await expect(store.decrement("1.2.3.4")).resolves.toBeUndefined();
    await expect(store.resetKey("1.2.3.4")).resolves.toBeUndefined();
  });

  it("reports no info from get() when the store is down, rather than a zero count", async () => {
    const store = storeFor();
    failNext = true;
    // Returning { totalHits: 0 } would assert the client is under the limit.
    await expect(store.get("1.2.3.4")).resolves.toBeUndefined();
  });
});

describe("every limiter uses it", () => {
  it("is wired into all nine limiters", () => {
    const fs = require("fs") as typeof import("fs");
    const path = require("path") as typeof import("path");
    const src = fs.readFileSync(path.resolve(__dirname, "../security.ts"), "utf8");

    for (const name of [
      "generalApiLimiter",
      "financialLimiter",
      "authLimiter",
      "accountLookupLimiter",
      "otpLimiter",
      "registrationLimiter",
      "publicSupportLimiter",
      "adminAuthLimiter",
      "adminOtpLimiter",
    ]) {
      const idx = src.indexOf(`export const ${name} = rateLimit({`);
      expect(idx, `${name} not found`).toBeGreaterThan(-1);
      expect(
        src.slice(idx, idx + 200),
        `${name} still uses the per-process MemoryStore`,
      ).toContain("store: sharedRateLimitStore(");
    }
  });

  it("gives each limiter a distinct namespace", () => {
    const fs = require("fs") as typeof import("fs");
    const path = require("path") as typeof import("path");
    const src = fs.readFileSync(path.resolve(__dirname, "../security.ts"), "utf8");
    const prefixes = [...src.matchAll(/sharedRateLimitStore\("([^"]+)"\)/g)].map((m) => m[1]);
    /*
     * 13 now. The most recent arrival, and it is a correction rather than a new endpoint:
     *
     *   pinVerifyLimiter ("pin-verify") — `POST /api/pin/verify` shipped inside
     *   `financialLimiter`, which is ONE SHARED BUCKET of 10 requests per minute across every
     *   money route. The card-section PIN gate calls verify on every entry to the Cards tab, so
     *   browsing cards spent the money allowance on view traffic and the next fund or withdrawal
     *   was refused — reported as the PIN screen not responding. A view gate and a wallet debit
     *   must not draw on one allowance, hence a bucket of its own, sized for navigation
     *   (30 / 5 min). The real defence against PIN guessing is unaffected: `verifyTransferPin`
     *   locks money-out for 24 hours after four wrong entries, per account, outliving any window.
     *
     * Previous arrival and why the blanket general limiter was not enough:
     *
     *   clientErrorLimiter ("client-error") — POST /api/client-error accepts browser
     *   crash reports and is unauthenticated by necessity, because the error boundary
     *   wraps the sign-in screen and a crash on the way to logging in is the one that
     *   costs the most to lose. An open, write-shaped endpoint that appends to
     *   `security_events` needs its own ceiling: a render loop in one browser, or a
     *   shell loop from anywhere, should not be able to grow that table.
     *
     * Previous arrivals:
     *
     *   supportChatLimiter ("support-chat") — the authenticated chatbot endpoint
     *   calls OpenAI on every request and can create tickets; a per-user throttle
     *   bounds cost and queue flooding.
     *
     *   accountLookupLimiter ("account-lookup") — the lookup discloses a customer's
     *   name (and, before the same fix, their email) for a given account number.
     *
     *   statementVerifyLimiter ("statement-verify") — unauthenticated by necessity,
     *   since the person checking a statement is a landlord with no PulsePay
     *   account, and it returns a closing balance.
     *
     * Latest arrival:
     *
     *   webhookLimiter ("webhook") — inbound PROVIDER deliveries, 600 / min per IP, and the
     *   reason it exists is a defect rather than a new endpoint. `/api/webhooks/*` sat under
     *   the blanket `generalApiLimiter` at 120/min per IP, sharing one budget with ordinary
     *   customer traffic from the same address. 9PSB deliver from at most three egress IPs and
     *   retry each event up to ten times, so a batch of account upgrades was answered `429` —
     *   which they record as a failed notification, and which leaves no trace on our side
     *   because the limiter answers before the webhook handler runs. Its own bucket, sized for
     *   a provider rather than a person, and `generalApiLimiter` now skips these paths.
     */
    expect(prefixes.length).toBe(14);
    expect(new Set(prefixes).size).toBe(14);
    expect(prefixes).toContain("client-error");
    expect(prefixes).toContain("webhook");
  });
});


// ───────────────────────────────────────────────────────────────────────────────
// The admin OTP budget belongs to the admin, not to a source address.
// ───────────────────────────────────────────────────────────────────────────────

describe("admin OTP limiter is keyed on the target admin", () => {
  const fs = require("fs") as typeof import("fs");
  const path = require("path") as typeof import("path");
  const src = fs.readFileSync(path.resolve(__dirname, "../security.ts"), "utf8");
  const block = src.slice(src.indexOf("export const adminOtpLimiter"), src.indexOf("LAYER 3"));

  it("keys on the subject, so N source addresses do not buy 3N guesses", () => {
    // The thing being guessed is a 6-digit code belonging to one administrator, so
    // the budget has to belong to that administrator. Keyed by IP, a NAT pool was
    // enough to get separate counters without any effort to distribute — observed
    // as 152.233.47.65 through .68 while probing this platform.
    expect(block).toContain("keyGenerator:");
    expect(block).toContain("`subject:${sessionUserId}`");
    expect(block).toContain("`subject:${claim.userId}`");
  });

  it("falls back to the IP only when no subject can be proven", () => {
    // An unauthenticated prober must still be bounded, and must not be able to
    // exhaust a real admin's budget on their behalf.
    expect(block).toMatch(/return `ip:\$\{ipKeyGenerator\(/);
  });

  it("normalises the IP fallback through ipKeyGenerator, or IPv6 bypasses it entirely", () => {
    /*
     * This closes a real gap that `express-rate-limit` was warning about on every boot:
     *
     *   > Custom keyGenerator appears to use request IP without calling the ipKeyGenerator
     *   > helper function for IPv6 addresses. This could allow IPv6 users to bypass limits.
     *
     * The fallback used the raw `req.ip`. An IPv4 client has one address; an IPv6 client is
     * routinely handed a whole `/64` prefix and can source from any address in it — so keying
     * on the full address handed one IPv6 prober an unlimited supply of separate
     * 3-per-10-minute budgets against admin OTP codes.
     *
     * That is precisely the attack the subject-keyed branches above exist to close, and the
     * fallback was reopening it in the one address family where it is worst. `ipKeyGenerator`
     * collapses IPv6 to its /64 and leaves IPv4 untouched.
     */
    expect(block).toContain("ipKeyGenerator(");
    // The raw address must not be the key any more.
    expect(block).not.toMatch(/return `ip:\$\{req\.ip/);
    expect(block).not.toMatch(/`ip:\$\{forwarded\}`/);
    // And the helper has to actually be imported, or this file would not compile.
    expect(src).toMatch(/import rateLimit, \{ ipKeyGenerator \} from "express-rate-limit"/);
  });

  it("never takes the subject from an unauthenticated body field", () => {
    // `req.body.userId` is caller-controlled: varying it per request would mint a
    // fresh budget every time, which is worse than keying on IP.
    expect(block).not.toMatch(/body\?\.userId/);
    expect(block).toContain("verifyAdminChallengeToken(");
  });

  it("keeps the window and budget it advertises", () => {
    expect(block).toContain("windowMs: 10 * 60_000");
    expect(block).toMatch(/max:\s*3/);
    // Only failures should count against a brute-force budget.
    expect(block).toContain("skipSuccessfulRequests: true");
  });
});
