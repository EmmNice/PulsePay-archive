/**
 * A migration that refuses to run must stop the server, not just log.
 *
 * ## The defect
 *
 * Four boot migrations rethrow deliberately — idempotency, security/KYC, fraud/audit and
 * card PCI, now joined by subscription dunning and account security. Each rethrow carries
 * a comment saying that serving money routes without that schema is worse than an outage.
 * The reasoning was right; the mechanism did not work.
 *
 * The boot sequence is an async IIFE that nobody awaits, and `app.ts` installs an
 * `unhandledRejection` handler that logs and deliberately keeps the process alive. That
 * handler is worth having — a stray runtime rejection should not take a payment server
 * down — but it also swallowed every fatal migration failure. The observable result was:
 *
 *   • one ERROR line,
 *   • a process that stayed up,
 *   • `registerRoutes` never reached, so not a single /api route existed,
 *   • `httpServer.listen()` in index.ts succeeding anyway, because it does not wait for
 *     the IIFE — so the log still said "Server listening".
 *
 * Railway health-checks /api/health, which lives inside `registerRoutes`, so the deploy
 * would fail its health check and the platform would keep the previous release serving.
 * Nothing down, nothing alerting, merged work sitting undeployed behind a container that
 * starts and 404s everything — the same silent-rollback failure verify-bundle.mjs exists
 * to catch, reached by a different route.
 *
 * ## How this was found, and how it is verified
 *
 * Booting the real production bundle against a real, empty Postgres: every ALTER TABLE
 * failed, all six fatal migrations threw, and the process still logged "Server
 * listening". After the fix the same run exits 1 and logs the refusal instead.
 *
 * That end-to-end check lives in `verify-migrations.mjs`, because it needs a database.
 * The assertions here are the cheap ones that run in the unit suite: they pin the shape
 * that makes the intent real, so a refactor cannot quietly restore the old behaviour.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const APP = readFileSync(join(import.meta.dirname, "..", "app.ts"), "utf8");
const INDEX = readFileSync(join(import.meta.dirname, "..", "index.ts"), "utf8");

describe("the boot sequence fails closed", () => {
  it("attaches a rejection handler to the boot IIFE", () => {
    /*
     * Without this the rejection reaches the global unhandledRejection guard, which is
     * documented as keeping the process alive — correct for runtime, catastrophic for
     * boot.
     */
    expect(APP).toMatch(/\}\)\(\)\.catch\(/);
  });

  it("exits non-zero rather than continuing to serve", () => {
    const handler = APP.slice(APP.indexOf("})().catch("));
    expect(handler).toContain("process.exit(1)");
  });

  it("says why in the log before exiting", () => {
    // The reason has to be the last thing in the log, because on a platform the only
    // artefact of a failed boot is the log.
    const handler = APP.slice(APP.indexOf("})().catch("));
    expect(handler).toMatch(/logger\.error/);
    expect(handler).toContain("Startup failed");
  });

  it("keeps the global rejection guard, which is a different concern", () => {
    /*
     * The fix must not be "remove the guard". A payment server should survive a stray
     * rejection from one request; it should not survive an unverified schema.
     */
    expect(APP).toContain('process.on("unhandledRejection"');
    expect(APP).toContain("process kept alive");
  });

  it("still listens independently of the boot IIFE, which is why the catch is needed", () => {
    // Pins the fact that makes this necessary: index.ts does not await app.ts's boot, so
    // "Server listening" proves nothing about whether the schema was verified.
    expect(INDEX).toContain("httpServer.listen(");
    expect(INDEX).not.toContain("await");
  });
});

describe("which migrations are allowed to stop the boot", () => {
  /**
   * The failure policy is deliberately split: schema that money correctness depends on
   * is fatal, everything else logs and continues. Pinned as a list because the split is
   * a judgement call that should be made deliberately, not drifted into.
   */
  const FATAL = [
    { fn: "runIdempotencyMigration", why: "payment idempotency" },
    { fn: "runMigrations", why: "security/KYC" },
    { fn: "runFraudMigration", why: "fraud monitoring and the append-only audit trail" },
    { fn: "runCardPciMigration", why: "card credentials at rest" },
    { fn: "runSubscriptionDunningMigration", why: "the recurring biller's uniqueness index" },
    { fn: "runAccountSecurityMigration", why: "lockout and restriction columns" },
    {
      fn: "runLimitUpgradeMigration",
      /*
       * Fatal for a stronger reason than the others. `assertSpendWithinLimits` selects
       * `premium_vip_daily_ngn` INSIDE the debit transaction, so if the column is absent that
       * SELECT raises, the transaction rolls back, and EVERY transfer fails — not just a VIP's.
       * Discovering that at the first payment rather than at boot would take the product down.
       */
      why: "the per-user limit columns the debit transaction reads",
    },
  ];

  for (const { fn, why } of FATAL) {
    it(`${fn} rethrows, because of ${why}`, () => {
      const call = APP.indexOf(`await ${fn}(`);
      expect(call, `${fn} is not called during boot`).toBeGreaterThan(-1);

      /*
       * Located STRUCTURALLY rather than by a fixed byte count.
       *
       * This used to slice 900 characters after the call and search for `throw e;`. That is the
       * same brittleness as any offset assertion: adding a migration — or even a comment —
       * between the call and its catch pushed the rethrow past the window, and the test failed
       * for a file that was entirely correct.
       *
       * The rethrow belongs to this call's own try block, so the check is that the first
       * `throw e;` after the call is not separated from it by the start of another `try {`.
       */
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
    /*
     * The counterpart assertion. Making everything fatal would mean a cosmetic backfill
     * failure could take payments offline, which is the opposite mistake.
     */
    for (const fn of ["runProviderRenameMigrations", "runStatementVerificationMigration", "runSupportTicketMigration"]) {
      const call = APP.indexOf(`await ${fn}(`);
      expect(call, `${fn} is not called during boot`).toBeGreaterThan(-1);
      expect(APP.slice(call, call + 400)).not.toContain("throw e;");
    }
  });
});
