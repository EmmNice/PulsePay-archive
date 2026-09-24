import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const APP = readFileSync(join(import.meta.dirname, "..", "app.ts"), "utf8");
const INDEX = readFileSync(join(import.meta.dirname, "..", "index.ts"), "utf8");

describe("the boot sequence fails closed", () => {
  it("attaches a rejection handler to the boot IIFE", () => {
    expect(APP).toMatch(/\}\)\(\)\.catch\(/);
  });

  it("exits non-zero rather than continuing to serve", () => {
    const handler = APP.slice(APP.indexOf("})().catch("));
    expect(handler).toContain("process.exit(1)");
  });

  it("says why in the log before exiting", () => {
    const handler = APP.slice(APP.indexOf("})().catch("));
    expect(handler).toMatch(/logger\.error/);
    expect(handler).toContain("Startup failed");
  });

  it("keeps the global rejection guard, which is a different concern", () => {
    expect(APP).toContain('process.on("unhandledRejection"');
    expect(APP).toContain("process kept alive");
  });

  it("still listens independently of the boot IIFE, which is why the catch is needed", () => {
    expect(INDEX).toContain("httpServer.listen(");
    expect(INDEX).not.toContain("await");
  });
});

describe("which migrations are allowed to stop the boot", () => {
  const FATAL = [
    { fn: "runIdempotencyMigration", why: "payment idempotency" },
    { fn: "runMigrations", why: "security/KYC" },
    { fn: "runFraudMigration", why: "fraud monitoring and the append-only audit trail" },
    { fn: "runCardPciMigration", why: "card credentials at rest" },
    { fn: "runSubscriptionDunningMigration", why: "the recurring biller's uniqueness index" },
    { fn: "runAccountSecurityMigration", why: "lockout and restriction columns" },
    {
      fn: "runLimitUpgradeMigration",
      why: "the per-user limit columns the debit transaction reads",
    },
  ];

  for (const { fn, why } of FATAL) {
    it(`${fn} rethrows, because of ${why}`, () => {
      const call = APP.indexOf(`await ${fn}(`);
      expect(call, `${fn} is not called during boot`).toBeGreaterThan(-1);

      const rethrow = APP.indexOf("throw e;", call);
      expect(rethrow, `${fn} must rethrow to stop the boot`).toBeGreaterThan(-1);
      const between = APP.slice(call, rethrow);
      expect(
        between.includes("\n  try {"),
        `${fn}'s rethrow belongs to a later try block, so its own failure is swallowed`,
      ).toBe(false);
    });
  }

  it("leaves the non-critical migrations logging and continuing", () => {
    for (const fn of ["runProviderRenameMigrations", "runStatementVerificationMigration", "runSupportTicketMigration"]) {
      const call = APP.indexOf(`await ${fn}(`);
      expect(call, `${fn} is not called during boot`).toBeGreaterThan(-1);
      expect(APP.slice(call, call + 400)).not.toContain("throw e;");
    }
  });
});
