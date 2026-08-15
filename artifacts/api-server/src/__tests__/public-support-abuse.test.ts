/**
 * The one public write on the platform.
 *
 * `POST /api/support/contact` is unauthenticated by design — a visitor who cannot
 * log in still needs to reach a human. It had no rate limit and no length limits,
 * and ten requests in a row all returned 201 against the live deployment.
 *
 * Every call creates a real ticket in the queue an agent works AND sends
 * notification mail, so that is simultaneously a way to bury genuine complaints
 * under noise, unbounded attacker-controlled rows in the database, and an
 * email-amplification vector aimed at the platform's own support inbox — the same
 * address that receives critical security alerts.
 */
import fs from "fs";
import path from "path";

import { describe, it, expect } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const SRC = path.resolve(__dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");

describe("public support endpoint", () => {
  const routes = read("support/routes.ts");

  it("is rate limited", () => {
    const line = routes.split("\n").find((l) => l.includes('app.post("/api/support/contact"'));
    expect(line).toBeTruthy();
    expect(line).toContain("publicSupportLimiter");
  });

  it("bounds every attacker-controlled field", () => {
    // The only previous ceiling was the global 12 MB JSON body limit, so one
    // unauthenticated request could store megabytes.
    expect(routes).toContain("const tooLong = ([");
    for (const field of ["name", "email", "phone", "subject", "message", "reference"]) {
      expect(routes, `${field} is unbounded`).toContain(`["${field}",`);
    }
  });

  it("rejects rather than truncating", () => {
    // A customer whose message was silently cut in half would not know the agent
    // is reading a fragment.
    expect(routes).toContain("is too long — please keep it under");
    expect(routes).not.toMatch(/message\)\.trim\(\)\.slice\(0,\s*\d+\)/);
  });

  it("still accepts a normal submission — the limiter must not break the form", () => {
    // Guard against over-correcting into a rule that rejects legitimate use: the
    // caps are far above any real complaint, and only the 6 named fields are
    // bounded.
    const caps = [...routes.matchAll(/\["(?:name|email|phone|subject|message|reference)",\s*\w+,\s*(\d+)\]/g)].map(
      (m) => Number(m[1]),
    );
    expect(caps.length).toBe(6);
    expect(Math.min(...caps)).toBeGreaterThanOrEqual(32);
    expect(caps.some((c) => c >= 5000)).toBe(true);
  });
});

describe("the limiter itself", () => {
  const security = read("security.ts");

  it("is scoped per IP per hour, not per process", () => {
    expect(security).toContain("export const publicSupportLimiter = rateLimit({");
    const idx = security.indexOf("export const publicSupportLimiter");
    const block = security.slice(idx, idx + 700);
    expect(block).toContain("windowMs: 60 * 60_000");
    expect(block).toMatch(/max:\s*5/);
  });

  it("explains itself, because a limit with no rationale gets raised on the first complaint", () => {
    const idx = security.indexOf("publicSupportLimiter");
    expect(security.slice(Math.max(0, idx - 1400), idx)).toMatch(/email-amplification|support inbox/);
  });
});
