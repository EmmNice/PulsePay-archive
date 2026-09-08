/**
 * The high-risk confirmation gates are real, and described accurately.
 *
 * ## What this replaces
 *
 * `fourEyes.ts` exported `requireExplicitConfirmation`, a middleware that answered 428
 * `CONFIRMATION_REQUIRED` unless a request carried `confirm: true`, plus a `HIGH_RISK_ACTIONS`
 * registry naming seven actions it applied to. Neither was ever mounted or called. The only
 * references to either, anywhere in the server, were two lines of prose on
 * `POST /api/admin/limit-upgrade-requests/:id/review` — and that prose said the gate WAS active
 * ("What it does carry is the `HIGH_RISK_ACTIONS` confirmation gate").
 *
 * The routes that needed the behaviour had hand-rolled it inline, so nothing was unprotected. The
 * defect was that the documented mechanism no longer matched the code, which is worse than a missing
 * control being obvious: somebody auditing the confirmation gates greps for the middleware, finds the
 * export and the comment claiming it is mounted, and stops looking.
 *
 * So the dead export is gone and the surviving behaviour is asserted HERE instead of being asserted
 * by a comment. A comment cannot fail.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dirname, "..");
const read = (rel: string) => readFileSync(join(SRC, rel), "utf8");

const ROUTES = read("routes/routes.ts");
const FOUR_EYES = read("fourEyes.ts");

/** Source with comments removed, so prose about a rule is never mistaken for the rule. */
const stripComments = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");

const ROUTES_CODE = stripComments(ROUTES);
const FOUR_EYES_CODE = stripComments(FOUR_EYES);

describe("the actions that need an explicit confirmation still demand one", () => {
  it("refuses without confirm: true in at least two places, and answers 428 each time", () => {
    /*
     * The two gates that exist: approving a limit upgrade (grants ₦5,000,000/day to one customer)
     * and sending an email broadcast (irreversible, reaches every customer in the audience).
     * Counted rather than spot-checked, so removing one fails here.
     */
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
    /*
     * A 428 that does not name the precondition makes the client guess. Both gates return
     * `requires: { confirm: true }`.
     */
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
    /*
     * The distinction that made the deletion safe. `requireDualControl` has four real call sites;
     * the confirmation middleware had none. Deleting the wrong one of these would remove a live
     * control from money routes.
     */
    expect(FOUR_EYES_CODE).toContain("export function requireDualControl");
    expect(FOUR_EYES_CODE).toContain("DUAL_CONTROL_ACTIONS");
    /*
     * Three MOUNTED call sites: the PND lift, the suspension lift, and the velocity-limit change.
     * `DUAL_CONTROL_ACTIONS` declares a fourth — `USER_BALANCE_ADJUST` — whose mount is currently
     * commented out on the balance-adjust route, so counting the declarations rather than the mounts
     * would report a control as live that is not.
     */
    expect([...ROUTES_CODE.matchAll(/dualControl\(DUAL_CONTROL_ACTIONS\./g)].length).toBe(3);
  });
});
