import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

import {
  autoFundDedupeKey,
  autoFundReference,
  firstOccurrenceAtOrAfter,
  isPastEndDate,
  isWithinCatchupWindow,
  LAGOS_UTC_OFFSET_MINUTES,
  MAX_CATCHUP_MS,
  MAX_MONTHLY_DAY,
  nextOccurrenceAfter,
  occurrenceKeyFor,
  validateCadence,
} from "../autoFundPolicy";

const SRC = path.join(__dirname, "..", "..");
const read = (rel: string) => fs.readFileSync(path.join(SRC, rel), "utf8");
const codeOnly = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

const ENGINE = codeOnly(read("vault/autoFund.ts"));
const MIGRATION = read("migrate_vault_autofund.ts");
const ROUTES = codeOnly(read("routes/routes.ts"));
// The create/edit/status logic moved out of the route handlers into this service, so that the
// Vault screen and Fin take one path with one set of rules — and so that every change records the
// configuration it replaced. The assertions below follow it there.
const CONFIG = codeOnly(read("vault/autoFundConfig.ts"));
const STORAGE = codeOnly(read("storage.ts"));

const lagos = (y: number, m: number, d: number, h: number, min = 0) =>
  new Date(Date.UTC(y, m - 1, d, h, min) - LAGOS_UTC_OFFSET_MINUTES * 60 * 1000);

describe("the cadence lands where the customer said", () => {
  it("resolves the time of day in Lagos, not UTC", () => {
    const next = firstOccurrenceAtOrAfter(
      { frequency: "daily", executionHour: 9, executionMinute: 0 },
      new Date(Date.UTC(2026, 0, 5, 0, 0)),
    );
    expect(next.toISOString()).toBe("2026-01-05T08:00:00.000Z");
    expect(next.getTime()).toBe(lagos(2026, 1, 5, 9).getTime());
  });

  it("takes tomorrow when today's slot has already passed", () => {
    const next = firstOccurrenceAtOrAfter(
      { frequency: "daily", executionHour: 9, executionMinute: 0 },
      lagos(2026, 1, 5, 10),
    );
    expect(next.getTime()).toBe(lagos(2026, 1, 6, 9).getTime());
  });

  it("does not fire immediately for a slot the customer is sitting exactly on", () => {
    const at = lagos(2026, 1, 5, 9);
    const next = firstOccurrenceAtOrAfter(
      { frequency: "weekly", executionDay: 1, executionHour: 9, executionMinute: 0 },
      at,
    );
    expect(next.getTime()).toBe(lagos(2026, 1, 12, 9).getTime());
  });

  it("finds the right weekday, counting Monday as 1", () => {
    const next = firstOccurrenceAtOrAfter(
      { frequency: "weekly", executionDay: 5, executionHour: 7, executionMinute: 30 },
      lagos(2026, 1, 5, 12),
    );
    expect(next.getTime()).toBe(lagos(2026, 1, 9, 7, 30).getTime());
  });

  it("treats Sunday as 7, not 0", () => {
    const next = firstOccurrenceAtOrAfter(
      { frequency: "weekly", executionDay: 7, executionHour: 9 },
      lagos(2026, 1, 5, 12),
    );
    expect(next.getTime()).toBe(lagos(2026, 1, 11, 9).getTime());
  });

  it("lands on the chosen day of the month", () => {
    const next = firstOccurrenceAtOrAfter(
      { frequency: "monthly", executionDay: 15, executionHour: 9 },
      lagos(2026, 1, 20, 9),
    );
    expect(next.getTime()).toBe(lagos(2026, 2, 15, 9).getTime());
  });

  it("survives February, which is the reason the cap is 28", () => {
    const jan28 = lagos(2026, 1, 28, 9);
    const feb = nextOccurrenceAfter(
      { frequency: "monthly", executionDay: 28, executionHour: 9, executionMinute: 0 },
      jan28,
    );
    expect(feb.getTime()).toBe(lagos(2026, 2, 28, 9).getTime());
    const mar = nextOccurrenceAfter(
      { frequency: "monthly", executionDay: 28, executionHour: 9, executionMinute: 0 },
      feb,
    );
    expect(mar.getTime()).toBe(lagos(2026, 3, 28, 9).getTime());
  });

  it("advances a whole year of monthly occurrences without drifting off the date", () => {
    let at = lagos(2026, 1, 10, 6, 15);
    for (let i = 0; i < 12; i++) {
      at = nextOccurrenceAfter(
        { frequency: "monthly", executionDay: 10, executionHour: 6, executionMinute: 15 },
        at,
      );
    }
    expect(at.getTime()).toBe(lagos(2027, 1, 10, 6, 15).getTime());
  });

  it("advances from the SCHEDULED instant, so a late worker does not push the schedule later", () => {
    const scheduled = lagos(2026, 1, 5, 9);
    const next = nextOccurrenceAfter(
      { frequency: "weekly", executionDay: 1, executionHour: 9, executionMinute: 0 },
      scheduled,
    );
    expect(next.getTime()).toBe(lagos(2026, 1, 12, 9).getTime());
    expect(next.getTime() - scheduled.getTime()).toBe(7 * 24 * 60 * 60 * 1000);
  });
});

describe("a cadence can never resolve to an invalid date", () => {
  const cadences = [
    { frequency: "daily" as const, executionHour: 9 },
    { frequency: "weekly" as const, executionDay: 7, executionHour: 9 },
    { frequency: "monthly" as const, executionDay: 15, executionHour: 9 },
    { frequency: "daily" as const, executionHour: 0, executionMinute: null },
  ];

  it.each(cadences)("resolves %o to a real instant", (cadence) => {
    const from = new Date(Date.UTC(2026, 0, 20, 9));
    const first = firstOccurrenceAtOrAfter(cadence, from);
    expect(Number.isNaN(first.getTime()), "an omitted minute must not produce Invalid Date").toBe(false);
    const next = nextOccurrenceAfter(cadence, first);
    expect(Number.isNaN(next.getTime())).toBe(false);
    expect(next.getTime()).toBeGreaterThan(first.getTime());
  });

  it("defaults an omitted minute to 0, matching the column default", () => {
    const without = firstOccurrenceAtOrAfter({ frequency: "daily", executionHour: 9 }, new Date(Date.UTC(2026, 0, 5)));
    const withZero = firstOccurrenceAtOrAfter(
      { frequency: "daily", executionHour: 9, executionMinute: 0 },
      new Date(Date.UTC(2026, 0, 5)),
    );
    expect(without.getTime()).toBe(withZero.getTime());
  });

  it("advances a MIDNIGHT schedule instead of freezing on it", () => {
    const cadence = { frequency: "daily" as const, executionHour: 0, executionMinute: 0 };
    let at = firstOccurrenceAtOrAfter(cadence, new Date(Date.UTC(2026, 0, 20, 9)));
    for (let i = 0; i < 5; i++) {
      const next = nextOccurrenceAfter(cadence, at);
      expect(next.getTime(), "a midnight schedule must move forward").toBeGreaterThan(at.getTime());
      expect(next.getTime() - at.getTime()).toBe(24 * 60 * 60 * 1000);
      at = next;
    }
  });

  it("keeps a Sunday-at-00:30 schedule on Sunday, which is Saturday in UTC", () => {
    const cadence = { frequency: "weekly" as const, executionDay: 7, executionHour: 0, executionMinute: 30 };
    const next = firstOccurrenceAtOrAfter(cadence, new Date(Date.UTC(2026, 0, 5, 12)));
    expect(next.toISOString()).toBe("2026-01-10T23:30:00.000Z");
    expect(next.getTime()).toBe(lagos(2026, 1, 11, 0, 30).getTime());
  });

  it("throws on an unusable HOUR rather than quietly debiting at midnight", () => {
    expect(() =>
      firstOccurrenceAtOrAfter(
        { frequency: "daily", executionHour: 99 } as never,
        new Date(),
      ),
    ).toThrow(/execution hour/i);
  });
});

describe("an occurrence has one identity, and it is derivable", () => {
  it("is the scheduled UTC instant to the minute", () => {
    expect(occurrenceKeyFor(new Date("2026-01-05T08:00:00.000Z"))).toBe("20260105T0800");
    expect(occurrenceKeyFor(new Date("2026-11-30T23:59:00.000Z"))).toBe("20261130T2359");
  });

  it("is the same key for the same instant, every time", () => {
    const instant = new Date("2026-03-01T08:00:00.000Z");
    expect(occurrenceKeyFor(instant)).toBe(occurrenceKeyFor(new Date(instant.getTime())));
  });

  it("carries minute precision, so a sub-daily cadence could not collide", () => {
    const a = occurrenceKeyFor(new Date("2026-01-05T08:00:00.000Z"));
    const b = occurrenceKeyFor(new Date("2026-01-05T20:00:00.000Z"));
    expect(a).not.toBe(b);
  });

  it("pads, so keys sort and cannot be ambiguous", () => {
    expect(occurrenceKeyFor(new Date("2026-02-03T04:05:00.000Z"))).toBe("20260203T0405");
  });
});

describe("the ledger reference is deterministic and prefix-matched", () => {
  it("derives from the schedule and the occurrence, with nothing random in it", () => {
    expect(autoFundReference(42, "20260105T0800")).toBe("VAULT-AF-42-20260105T0800");
  });

  it("keeps the prefix the partial unique index looks for", () => {
    expect(autoFundReference(1, "X")).toMatch(/^VAULT-AF-/);
    expect(MIGRATION).toContain("LIKE 'VAULT-AF-%'");
  });

  it("gives every notification its own per-occurrence dedupe key", () => {
    const funded = autoFundDedupeKey(7, "20260105T0800", "funded");
    const short = autoFundDedupeKey(7, "20260105T0800", "insufficient");
    expect(funded).not.toBe(short);
    expect(autoFundDedupeKey(7, "20260105T0800", "funded")).toBe(funded);
  });
});

describe("a long outage does not become a burst of debits", () => {
  it("runs an occurrence that is only a little late", () => {
    const scheduled = new Date("2026-01-05T08:00:00.000Z");
    const now = new Date(scheduled.getTime() + 30 * 60 * 1000);
    expect(isWithinCatchupWindow(scheduled, now)).toBe(true);
  });

  it("skips one that is older than the catch-up window", () => {
    const scheduled = new Date("2026-01-05T08:00:00.000Z");
    const now = new Date(scheduled.getTime() + MAX_CATCHUP_MS + 1000);
    expect(isWithinCatchupWindow(scheduled, now)).toBe(false);
  });

  it("keeps the window longer than a deploy and shorter than a cadence", () => {
    expect(MAX_CATCHUP_MS).toBeGreaterThan(60 * 60 * 1000);
    expect(MAX_CATCHUP_MS).toBeLessThan(24 * 60 * 60 * 1000);
  });
});

describe("the end date is honoured against the scheduled instant", () => {
  it("still runs an occurrence that came due before the end date", () => {
    const endDate = new Date("2026-06-30T23:00:00.000Z");
    const scheduled = new Date("2026-06-30T08:00:00.000Z");
    expect(isPastEndDate(endDate, scheduled)).toBe(false);
  });

  it("stops after it", () => {
    const endDate = new Date("2026-06-30T23:00:00.000Z");
    expect(isPastEndDate(endDate, new Date("2026-07-01T08:00:00.000Z"))).toBe(true);
  });

  it("treats no end date as open-ended", () => {
    expect(isPastEndDate(null, new Date("2099-01-01T00:00:00.000Z"))).toBe(false);
  });
});

describe("the cadence validator refuses what the database would refuse", () => {
  it("accepts the three frequencies and nothing else", () => {
    for (const frequency of ["daily", "weekly", "monthly"]) {
      const day = frequency === "daily" ? null : 1;
      expect(validateCadence({ frequency, executionDay: day, executionHour: 9 }).ok).toBe(true);
    }
    expect(validateCadence({ frequency: "fortnightly", executionHour: 9 }).ok).toBe(false);
    expect(validateCadence({ frequency: "", executionHour: 9 }).ok).toBe(false);
  });

  it("accepts any day of the month, and a short month runs on its last day", () => {
    expect(validateCadence({ frequency: "monthly", executionDay: 31, executionHour: 9 }).ok).toBe(true);
    expect(validateCadence({ frequency: "monthly", executionDay: 32, executionHour: 9 }).ok).toBe(false);
    expect(MAX_MONTHLY_DAY).toBe(31);
    // The 31st after 31 January 2027 is 28 February 2027 (09:00 Lagos = 08:00 UTC).
    const feb = nextOccurrenceAfter(
      { frequency: "monthly", executionDay: 31, executionHour: 9 },
      new Date("2027-01-31T08:00:00.000Z"),
    );
    expect(feb.toISOString()).toBe("2027-02-28T08:00:00.000Z");
  });

  it("rejects a weekly day outside 1–7", () => {
    expect(validateCadence({ frequency: "weekly", executionDay: 0, executionHour: 9 }).ok).toBe(false);
    expect(validateCadence({ frequency: "weekly", executionDay: 8, executionHour: 9 }).ok).toBe(false);
  });

  it("rejects a missing day rather than defaulting one", () => {
    expect(validateCadence({ frequency: "weekly", executionHour: 9 }).ok).toBe(false);
    expect(validateCadence({ frequency: "monthly", executionHour: 9 }).ok).toBe(false);
  });

  it("rejects a day sent WITH a daily frequency instead of ignoring it", () => {
    expect(validateCadence({ frequency: "daily", executionDay: 3, executionHour: 9 }).ok).toBe(false);
  });

  it("rejects times outside the clock", () => {
    expect(validateCadence({ frequency: "daily", executionHour: 24 }).ok).toBe(false);
    expect(validateCadence({ frequency: "daily", executionHour: -1 }).ok).toBe(false);
    expect(validateCadence({ frequency: "daily", executionHour: 9, executionMinute: 60 }).ok).toBe(false);
    expect(validateCadence({ frequency: "daily", executionHour: 9.5 }).ok).toBe(false);
  });
});

describe("money moves at most once per occurrence", () => {
  it("does it all in ONE transaction", () => {
    const fn = ENGINE.slice(ENGINE.indexOf("export async function runOneOccurrence"));
    expect(fn).not.toBe("");
    expect(fn).toContain("db.transaction");
    const body = fn.slice(0, fn.indexOf("export async function claimDueScheduleIds"));
    expect((body.match(/db\.transaction\(/g) ?? []).length).toBe(1);
  });

  it("writes the occurrence row in the same transaction as the debit", () => {
    const body = ENGINE.slice(
      ENGINE.indexOf("export async function runOneOccurrence"),
      ENGINE.indexOf("export async function claimDueScheduleIds"),
    );
    const debitAt = body.indexOf("update(wallets)");
    const occurrenceAt = body.indexOf("insert(vaultAutoFundOccurrences)");
    const txCloseAt = body.lastIndexOf("});");
    expect(debitAt).toBeGreaterThan(-1);
    expect(occurrenceAt).toBeGreaterThan(-1);
    expect(occurrenceAt).toBeLessThan(txCloseAt);
    expect(debitAt).toBeLessThan(txCloseAt);
  });

  it("guards the balance INSIDE the update statement, not with an if", () => {
    const body = ENGINE.slice(ENGINE.indexOf("export async function runOneOccurrence"));
    expect(body).toMatch(/\$\{wallets\.balance\} >= \$\{amountText\}::numeric/);
    expect(body).toContain("if (debited.length === 0)");
  });

  it("locks the wallet row before it moves anything", () => {
    const body = ENGINE.slice(ENGINE.indexOf("export async function runOneOccurrence"));
    const lockAt = body.indexOf("FOR UPDATE");
    const updateAt = body.indexOf("update(wallets)");
    expect(lockAt).toBeGreaterThan(-1);
    expect(lockAt).toBeLessThan(updateAt);
  });

  it("treats a unique violation as success-by-someone-else, not as an error", () => {
    expect(ENGINE).toContain('=== "23505"');
    expect(ENGINE).toMatch(/if \(isUniqueViolation\(err\)\) return null;/);
  });

  it("writes the deterministic reference onto the ledger row", () => {
    const body = ENGINE.slice(ENGINE.indexOf("export async function runOneOccurrence"));
    expect(body).toMatch(/gatewayTransactionReference: autoFundReference\(/);
  });

  it("uses the shared kobo snapshot helper rather than its own arithmetic", () => {
    expect(ENGINE).toContain("runningBalance(debited[0].balance");
  });

  it("never partially funds", () => {
    const body = ENGINE.slice(ENGINE.indexOf("export async function runOneOccurrence"));
    expect(body).not.toMatch(/Math\.min\([^)]*balance/i);
    expect(body).not.toMatch(/partial/i);
    const shortPath = body.slice(body.indexOf("if (debited.length === 0)"));
    const nextUpdate = shortPath.indexOf("update(wallets)");
    expect(nextUpdate, "the insufficient-funds branch must not debit").toBe(-1);
  });

  it("leaves the schedule active after a shortfall, with no retry ladder", () => {
    const body = ENGINE.slice(ENGINE.indexOf("export async function runOneOccurrence"));
    expect(body).not.toMatch(/nextRetryAt|retryCount|dunning/i);
    const shortPath = body.slice(body.indexOf("status: OCCURRENCE_INSUFFICIENT"));
    expect(shortPath.slice(0, 900)).toContain("nextRunAt");
  });
});

describe("a cancelled vault can never be funded", () => {
  it("re-reads the vault under a row lock inside the money transaction", () => {
    const body = ENGINE.slice(
      ENGINE.indexOf("export async function runOneOccurrence"),
      ENGINE.indexOf("export async function claimDueScheduleIds"),
    );
    const vaultRead = body.indexOf("from(vaultSavings)");
    const debit = body.indexOf("update(wallets)");
    expect(vaultRead).toBeGreaterThan(-1);
    expect(vaultRead, "the vault must be read BEFORE the wallet is debited").toBeLessThan(debit);
    const vaultBlock = body.slice(vaultRead, vaultRead + 400);
    expect(vaultBlock, "and under a lock").toContain('.for("update")');
  });

  it("refuses a broken vault and a completed one, terminally", () => {
    const body = ENGINE.slice(ENGINE.indexOf("export async function runOneOccurrence"));
    expect(body).toContain("vault.isBroken");
    expect(body).toContain("vault.isCompleted");
    expect(body).toContain('recordSkip("vault_cancelled", true)');
    expect(body).toContain('recordSkip("vault_completed", true)');
  });

  it("re-reads the schedule status too, because the claim was outside the transaction", () => {
    const body = ENGINE.slice(ENGINE.indexOf("export async function runOneOccurrence"));
    expect(body).toContain("if (schedule.status !== AUTOFUND_ACTIVE) return null;");
    expect(body).toMatch(/schedule\.nextRunAt\.getTime\(\) > now\.getTime\(\)/);
  });

  it("stops the schedule in the same transaction that closes the vault", () => {
    const fn = STORAGE.slice(STORAGE.indexOf("async withdrawFromVault"));
    const call = fn.indexOf("deactivateSchedulesForVault");
    expect(call).toBeGreaterThan(-1);
    expect(call).toBeLessThan(fn.indexOf("return { vault: updated"));
  });

  it("stops PAUSED schedules as well as active ones", () => {
    const fn = ENGINE.slice(ENGINE.indexOf("export async function deactivateSchedulesForVault"));
    expect(fn).toContain("<> ${AUTOFUND_CANCELLED}");
    expect(fn).not.toMatch(/eq\(vaultAutoFundSchedules\.status, AUTOFUND_ACTIVE\)/);
  });

  it("gives the schedule back PAUSED when a withdrawal is cancelled", () => {
    const fn = ENGINE.slice(ENGINE.indexOf("export async function reinstateSchedulesForVault"));
    expect(fn).toContain("status: AUTOFUND_PAUSED");
    expect(fn).toContain('eq(vaultAutoFundSchedules.cancelledReason, "vault_cancelled")');
    expect(STORAGE.slice(STORAGE.indexOf("async cancelVaultPayout"))).toContain(
      "reinstateSchedulesForVault",
    );
  });
});

describe("the database enforces what the code intends", () => {
  it("creates the once-only unique index", () => {
    expect(MIGRATION).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS vault_autofund_occurrence_once[\s\S]{0,160}\(schedule_id, occurrence_key\)/,
    );
  });

  it("creates the ledger-side duplicate guard, partial on the prefix", () => {
    expect(MIGRATION).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS uniq_vault_autofund_ref[\s\S]{0,200}WHERE gateway_transaction_reference LIKE 'VAULT-AF-%'/,
    );
  });

  it("REFUSES to report success if either unique index is missing or not unique", () => {
    expect(MIGRATION).toContain("vault_autofund_occurrence_once");
    expect(MIGRATION).toMatch(/CREATE UNIQUE INDEX/i);
    expect(MIGRATION).toMatch(/throw new Error\([\s\S]{0,200}is missing/);
    expect(MIGRATION).toMatch(/throw new Error\([\s\S]{0,200}NOT UNIQUE/);
  });

  it("allows only one live schedule per vault", () => {
    expect(MIGRATION).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS vault_autofund_one_live_per_vault[\s\S]{0,200}WHERE status IN \('active', 'paused'\)/,
    );
  });

  it("pins the day range, the amount and the statuses in CHECK constraints", () => {
    expect(MIGRATION).toContain("BETWEEN 1 AND 31");
    expect(MIGRATION).toContain("BETWEEN 1 AND 7");
    expect(MIGRATION).toContain("amount_kobo > 0");
    expect(MIGRATION).toContain("status IN ('active', 'paused', 'cancelled')");
  });

  it("makes a funded occurrence impossible without its ledger row", () => {
    expect(MIGRATION).toContain("status <> 'funded' OR transaction_id IS NOT NULL");
  });

  it("is registered at boot", () => {
    const app = codeOnly(read("app.ts"));
    expect(app).toContain("runVaultAutoFundMigration()");
  });
});

describe("the worker runs without the app being open", () => {
  it("is registered as a cron job, not triggered by a request", () => {
    const app = codeOnly(read("app.ts"));
    expect(app).toMatch(/name:\s*"vault-auto-fund"/);
    expect(app).toContain("runDueAutoFunding()");
  });

  it("polls often enough to honour the minute the customer picked", () => {
    const app = read("app.ts");
    const at = app.indexOf('name: "vault-auto-fund"');
    expect(at).toBeGreaterThan(-1);
    expect(app.slice(at, at + 200)).toContain("5 * 60_000");
  });

  it("is marked critical, so a stalled money job raises an alert rather than going quiet", () => {
    // It moves customer money on a schedule. A sweep that silently stops running is the failure mode
    // with no symptom, so repeated failures raise `scheduled_job_failing`.
    const app = read("app.ts");
    const at = app.indexOf('name: "vault-auto-fund"');
    expect(app.slice(at, at + 300)).toMatch(/critical:\s*true/);
  });

  it("claims with SKIP LOCKED so replicas cannot both do one occurrence", () => {
    expect(ENGINE).toContain('.for("update", { skipLocked: true })');
  });

  it("contains a failure to one schedule", () => {
    const driver = ENGINE.slice(ENGINE.indexOf("export async function runDueAutoFunding"));
    expect(driver).toContain("try {");
    expect(driver).toContain("catch");
  });

  it("cannot spin for ever on rows it has just advanced", () => {
    const driver = ENGINE.slice(ENGINE.indexOf("export async function runDueAutoFunding"));
    expect(driver).toContain("seen");
    expect(driver).toContain("MAX_BATCHES_PER_RUN");
  });

  it("notifies OUTSIDE the money transaction", () => {
    expect(ENGINE, "the engine must not notify").not.toContain("notifyUser");
    const app = codeOnly(read("app.ts"));
    expect(app).toContain("notifyAutoFundOutcomes(outcomes)");
  });
});

describe("the customer can see and change it, without rewriting history", () => {
  it("exposes create, read, edit, pause, resume and cancel", () => {
    expect(ROUTES).toContain('app.get("/api/vault/:id/auto-fund"');
    expect(ROUTES).toContain('"/api/vault/:id/auto-fund"');
    expect(ROUTES).toContain('"/api/vault/auto-fund/:id"');
    expect(ROUTES).toContain('"/api/vault/auto-fund/:id/:action"');
    expect(ROUTES, "the inline-regex form is an Express 5 boot crash").not.toContain(
      ":action(pause|resume|cancel)",
    );
  });

  it("requires the PIN to CREATE the mandate", () => {
    const create = ROUTES.slice(ROUTES.indexOf('app.post(\n    "/api/vault/:id/auto-fund"'));
    expect(create.slice(0, 900)).toContain('requirePinForDebit(getUserId, "transfer")');
    expect(create.slice(0, 900)).toContain('idempotent("vault.autofund.create"');
  });

  it("does NOT require the PIN to stop one", () => {
    const action = ROUTES.slice(ROUTES.indexOf('"/api/vault/auto-fund/:id/:action"'));
    expect(action.slice(0, 400)).not.toContain("requirePinForDebit");
    expect(action.slice(0, 400)).not.toContain("requireNoLockout");
  });

  it("recomputes the next run on an edit instead of inheriting the old one", () => {
    const update = CONFIG.slice(CONFIG.indexOf("export async function updateAutoFundSchedule"));
    expect(update).toContain("firstOccurrenceAtOrAfter");
  });

  it("never touches occurrence rows from an edit", () => {
    expect(ROUTES).not.toMatch(/update\(vaultAutoFundOccurrences\)/);
    expect(ROUTES).not.toMatch(/delete\(vaultAutoFundOccurrences\)/);
    expect(ENGINE).not.toMatch(/update\(vaultAutoFundOccurrences\)/);
  });

  it("shows past occurrences even after the schedule is gone", () => {
    const get = ROUTES.slice(ROUTES.indexOf('app.get("/api/vault/:id/auto-fund"'));
    const block = get.slice(0, 2200);
    expect(block).toContain("from(vaultAutoFundOccurrences)");
    expect(block).toContain("schedule: schedule ?? null");
  });

  it("scopes every read and write to the owner in the WHERE clause", () => {
    const get = ROUTES.slice(ROUTES.indexOf('app.get("/api/vault/:id/auto-fund"'));
    expect(get.slice(0, 1400)).toContain("eq(vaultAutoFundSchedules.userId, userId)");
    // Every service entry point filters on the owner as well as the id, so no caller — route or
    // Fin — can reach a schedule belonging to somebody else.
    for (const fn of [
      "updateAutoFundSchedule",
      "setAutoFundStatus",
      "listConfigHistory",
      "previousConfigFor",
    ]) {
      const block = CONFIG.slice(CONFIG.indexOf(`export async function ${fn}`));
      expect(block.slice(0, 2600), fn).toMatch(/userId|input\.userId/);
    }
    const update = CONFIG.slice(CONFIG.indexOf("export async function updateAutoFundSchedule"));
    expect(update.slice(0, 1800)).toContain("eq(vaultAutoFundSchedules.userId, input.userId)");
  });

  it("serves the rules instead of asking the client to hardcode them", () => {
    expect(ROUTES).toContain('app.get("/api/vault/auto-fund/limits"');
    expect(ROUTES).toContain("maxMonthlyDay: MAX_MONTHLY_DAY");
  });

  it("refuses to schedule funding for a closed vault at creation, not only at execution", () => {
    const create = CONFIG.slice(CONFIG.indexOf("export async function createAutoFundSchedule"));
    expect(create.slice(0, 3000)).toContain("eq(vaultSavings.isBroken, false)");
  });

  it("records a configuration version on every change, so an edit cannot erase the old one", () => {
    // The defect this closes: the edit path was an UPDATE in place, so the configuration a customer
    // replaced stopped existing and "what was it before" could only be guessed from occurrences.
    for (const fn of ["createAutoFundSchedule", "updateAutoFundSchedule", "setAutoFundStatus"]) {
      const block = CONFIG.slice(CONFIG.indexOf(`export async function ${fn}`));
      expect(block.slice(0, 3000), fn).toContain("writeConfigVersion");
    }
  });

  it("writes the version inside the same transaction as the change", () => {
    // Separate transactions would allow a crash between them, leaving a schedule whose history
    // disagrees with it.
    const write = CONFIG.slice(CONFIG.indexOf("async function writeConfigVersion"), CONFIG.indexOf("function reasonForEdit"));
    // Both halves go through the transaction handle `tx`, never the module-level `db`: the version
    // has to be written in the same transaction as the schedule change it describes.
    expect(write).toMatch(/tx\s*\.\s*insert\(vaultAutoFundConfigVersions\)/);
    expect(write).toMatch(/tx\s*\.\s*update\(vaultAutoFundConfigVersions\)/);
    expect(write).not.toMatch(/\bdb\s*\.\s*(insert|update)\(/);
  });
});

describe("a stopped schedule is announced", () => {
  const AUTOFUND = read("vault/autoFundNotify.ts");
  const STORAGE = read("storage.ts");
  const VAULT_SCREEN = fs.readFileSync(
    path.join(SRC, "..", "..", "pulsepay-mobile", "app", "vault-detail.tsx"),
    "utf8",
  );

  it("there is a notifier, and it says the money is safe", () => {
    expect(AUTOFUND).toContain("export async function notifySchedulesStopped");
    expect(AUTOFUND).toMatch(/Funds already deposited are not affected/);
  });

  it("says nothing when nothing was stopped", () => {
    expect(AUTOFUND).toMatch(/if \(args\.stopped <= 0\) return;/);
  });

  it("dedupes on the VAULT, so stopping two schedules sends one message", () => {
    expect(AUTOFUND).toMatch(/dedupeKey: `vault-autofund-stopped:\$\{args\.vaultId\}`/);
  });

  it("is called from both paths that stop a schedule", () => {
    const calls = STORAGE.match(/void notifySchedulesStopped\(\{/g) ?? [];
    expect(calls).toHaveLength(2);
  });

  it("is called AFTER the transaction commits, not inside it", () => {
    for (const fn of ["withdrawFromVault", "closeEmptyVault"]) {
      const at = STORAGE.indexOf(`async ${fn}(`);
      expect(at, `${fn} not found`).toBeGreaterThan(-1);
      const body = STORAGE.slice(at, STORAGE.indexOf("\n  async ", at + 10));
      const captured = body.indexOf("stoppedSchedules = await deactivateSchedulesForVault");
      const notified = body.indexOf("void notifySchedulesStopped");
      expect(captured, `${fn} must capture the count`).toBeGreaterThan(-1);
      expect(notified, `${fn} must notify`).toBeGreaterThan(captured);
      expect(body.slice(captured, notified)).toContain("});");
    }
  });

  it("stopping automatic funding asks first, because it cannot be undone", () => {
    expect(VAULT_SCREEN).toContain("const confirmStopAutoFund = ");
    expect(VAULT_SCREEN).toMatch(/onPress=\{confirmStopAutoFund\}/);
    expect(VAULT_SCREEN).toMatch(/Stop automatic funding\?/);
    expect(VAULT_SCREEN).toMatch(/cannot be restarted/);
  });

  it("does NOT confirm pause, which is reversible in one tap", () => {
    expect(VAULT_SCREEN).toMatch(/onPress=\{\(\) => void handleAutoFundAction\('pause'\)\}/);
  });
});
