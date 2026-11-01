import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(join(SRC, rel), "utf8");

const ROUTES = read("routes/routes.ts");
const FOUR_EYES = read("fourEyes.ts");

const stripComments = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");

const ROUTES_CODE = stripComments(ROUTES);
const FOUR_EYES_CODE = stripComments(FOUR_EYES);

describe("the actions that need an explicit confirmation still demand one", () => {
  it("refuses without confirm: true in at least two places, and answers 428 each time", () => {
    const guards = [...ROUTES_CODE.matchAll(/confirm !== true/g)];
    expect(guards.length).toBeGreaterThanOrEqual(2);

    const refusals = [...ROUTES_CODE.matchAll(/code:\s*"CONFIRMATION_REQUIRED"/g)];
    expect(refusals.length).toBe(guards.length);
  });

  it("uses 428 rather than 400, so a client can tell a missing step from a bad request", () => {
    for (const match of ROUTES_CODE.matchAll(/code:\s*"CONFIRMATION_REQUIRED"/g)) {
      const before = ROUTES_CODE.slice(Math.max(0, match.index! - 200), match.index!);
      expect(before).toContain("428");
    }
  });

  it("tells the caller what to send", () => {
    const withRequires = [...ROUTES_CODE.matchAll(/requires:\s*\{\s*confirm:\s*true\s*\}/g)];
    expect(withRequires.length).toBeGreaterThanOrEqual(2);
  });
});

describe("the dead confirmation middleware is gone and stays gone", () => {
  it("fourEyes.ts no longer exports an unmounted confirmation middleware", () => {
    expect(FOUR_EYES_CODE).not.toContain("requireExplicitConfirmation");
    expect(FOUR_EYES_CODE).not.toContain("HIGH_RISK_ACTIONS");
    expect(FOUR_EYES_CODE).not.toContain("riskLevelFor");
  });

  it("nothing anywhere references them, which is why they were removable", () => {
    expect(ROUTES_CODE).not.toContain("requireExplicitConfirmation");
    expect(ROUTES_CODE).not.toContain("HIGH_RISK_ACTIONS");
  });

  it("keeps the dual-control machinery, which IS mounted", () => {
    expect(FOUR_EYES_CODE).toContain("export function requireDualControl");
    expect(FOUR_EYES_CODE).toContain("DUAL_CONTROL_ACTIONS");
    // Stuck-bill refund, PND lift, unsuspend, velocity limits — and identity erasure (passed to the identity console).
    const mounts = [...ROUTES_CODE.matchAll(/dualControl\(DUAL_CONTROL_ACTIONS\.([A-Z_]+)\)/g)].map((m) => m[1]).sort();
    expect(mounts).toEqual(["BILL_STUCK_REFUND", "IDENTITY_ERASE", "USER_PND_LIFT", "USER_UNSUSPEND", "VELOCITY_LIMITS_UPDATE"]);
  });
});
