/**
 * Vault auto-funding: the cadence maths, and the properties that stop money moving twice.
 *
 * ## Two kinds of assertion in this file, on purpose
 *
 * The cadence functions are pure, so they are tested by CALLING them — real dates in, real dates
 * out. That is the only honest way to know that a monthly schedule survives February.
 *
 * The engine cannot be called without Postgres (it is one long `db.transaction`), so its money-safety
 * properties are asserted STRUCTURALLY, against the source. That is a weaker form of test and it is
 * used deliberately rather than lazily: the properties in question are "the guard is inside the
 * UPDATE statement" and "the occurrence insert is in the same transaction as the debit", and those
 * are facts about the shape of the code. A behavioural test with a real database would prove the happy
 * path and would NOT prove that a future edit moved the guard out of the statement, which is the
 * regression that would cost a customer money.
 *
 * `vaultAndSpendGuards.test.ts` reads `routes.ts` as text for the same reason, and this file follows
 * that precedent.
 */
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
/** Comments stripped, so prose describing a rule can never satisfy an assertion about it. */
const codeOnly = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ");

const ENGINE = codeOnly(read("vault/autoFund.ts"));
const MIGRATION = read("migrate_vault_autofund.ts");
const ROUTES = codeOnly(read("routes/routes.ts"));
const STORAGE = codeOnly(read("storage.ts"));

/** 09:00 in Lagos is 08:00 UTC. Spelled out so the expectations below are readable. */
const lagos = (y: number, m: number, d: number, h: number, min = 0) =>
  new Date(Date.UTC(y, m - 1, d, h, min) - LAGOS_UTC_OFFSET_MINUTES * 60 * 1000);

describe("the cadence lands where the customer said", () => {
  it("resolves the time of day in Lagos, not UTC", () => {
    /*
     * The whole point of the offset. A customer asking for 09:00 must not be debited at 09:00 UTC,
     * which is 10:00 where they are.
     */
    const next = firstOccurrenceAtOrAfter(
      { frequency: "daily", executionHour: 9, executionMinute: 0 },
      new Date(Date.UTC(2026, 0, 5, 0, 0)),
    );
    expect(next.toISOString()).toBe("2026-01-05T08:00:00.000Z");
    expect(next.getTime()).toBe(lagos(2026, 1, 5, 9).getTime());
  });

  it("takes tomorrow when today's slot has already passed", () => {
    // 10:00 Lagos on the 5th, asking for 09:00 daily: today is gone.
    const next = firstOccurrenceAtOrAfter(
      { frequency: "daily", executionHour: 9, executionMinute: 0 },
      lagos(2026, 1, 5, 10),
    );
    expect(next.getTime()).toBe(lagos(2026, 1, 6, 9).getTime());
  });

  it("does not fire immediately for a slot the customer is sitting exactly on", () => {
    /*
     * Creating "Mondays at 09:00" AT 09:00 on a Monday should schedule next Monday, not debit on the
     * spot. `>` rather than `>=` is what makes that true, and an off-by-one here is an unexpected
     * immediate debit at setup time.
     */
    const at = lagos(2026, 1, 5, 9); // 2026-01-05 is a Monday.
    const next = firstOccurrenceAtOrAfter(
      { frequency: "weekly", executionDay: 1, executionHour: 9, executionMinute: 0 },
      at,
    );
    expect(next.getTime()).toBe(lagos(2026, 1, 12, 9).getTime());
  });

  it("finds the right weekday, counting Monday as 1", () => {
    // From Monday the 5th, asking for Friday (5): the 9th.
    const next = firstOccurrenceAtOrAfter(
      { frequency: "weekly", executionDay: 5, executionHour: 7, executionMinute: 30 },
      lagos(2026, 1, 5, 12),
    );
    expect(next.getTime()).toBe(lagos(2026, 1, 9, 7, 30).getTime());
  });

  it("treats Sunday as 7, not 0", () => {
    /*
     * `getUTCDay()` returns 0 for Sunday, which is the off-by-one this converts. Getting it wrong
     * sends every Sunday schedule to Monday.
     */
    const next = firstOccurrenceAtOrAfter(
      { frequency: "weekly", executionDay: 7, executionHour: 9 },
      lagos(2026, 1, 5, 12),
    );
    expect(next.getTime()).toBe(lagos(2026, 1, 11, 9).getTime()); // Sunday 11 Jan 2026.
  });

  it("lands on the chosen day of the month", () => {
    const next = firstOccurrenceAtOrAfter(
      { frequency: "monthly", executionDay: 15, executionHour: 9 },
      lagos(2026, 1, 20, 9),
    );
    expect(next.getTime()).toBe(lagos(2026, 2, 15, 9).getTime());
  });

  it("survives February, which is the reason the cap is 28", () => {
    /*
     * The 28th exists in every month of every year, leap or not. This walks a monthly schedule
     * across the February boundary in a non-leap year — the case that breaks a naive `setUTCMonth`.
     */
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
    /*
     * The bug this catches is cumulative: an advance that works once can still slide by a day per
     * month if it adds "30 days" instead of "one month". Twelve iterations is enough to see it.
     */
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
    /*
     * The drift bug. If the next occurrence were computed from `now`, a pass that ran four hours
     * late would move a 09:00 weekly debit to 13:00 — and again the next week, until it had wandered
     * across the day. Advancing from the scheduled instant keeps the customer's slot.
     */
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
  /*
   * ── FOUND BY THIS SUITE, IN ITS OWN FIRST RUN ───────────────────────────────
   *
   * `executionMinute` was a required field on `Cadence`, and two tests below omitted it. The result
   * was not a type error at runtime — it was `Date.UTC(2026, 0, 11, 9, undefined)` returning `NaN`,
   * so the function handed back an **Invalid Date**. Assigned to `nextRunAt` that becomes a NOT NULL
   * timestamp insert failing somewhere unrelated, with nothing pointing at the missing field.
   *
   * A pure date function that can return `Invalid Date` is a trap regardless of how it was called, so
   * the fix was in the policy module rather than in the test expectations: the minute now carries the
   * same default as its column, and these assertions exist so it stays that way.
   */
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
    /*
     * ── THE SECOND BUG THIS SUITE FOUND, AND THE MORE INTERESTING ONE ──────────
     *
     * Midnight in Lagos is 23:00 UTC on the PREVIOUS day. The first implementation attached the
     * wall-clock time to the UTC calendar day of the reference instant, so for hours from 01:00
     * onwards it was right and every other test in this file passed.
     *
     * At 00:00–00:59 it added one UTC day, re-derived the day from UTC parts, and landed back on the
     * instant it started from — returning the same value for ever. `nextRunAt` would freeze, and a
     * customer with a midnight schedule would be funded once and then silently never again.
     *
     * It could not double-debit, and that is worth stating: the occurrence key is derived from the
     * scheduled instant, so every retry recomputed the same key and the unique constraint refused it.
     * The idempotency guarantee turned a date bug into a stuck schedule rather than duplicated money,
     * which is exactly why it lives in the database and not in an `if`.
     */
    const cadence = { frequency: "daily" as const, executionHour: 0, executionMinute: 0 };
    let at = firstOccurrenceAtOrAfter(cadence, new Date(Date.UTC(2026, 0, 20, 9)));
    for (let i = 0; i < 5; i++) {
      const next = nextOccurrenceAfter(cadence, at);
      expect(next.getTime(), "a midnight schedule must move forward").toBeGreaterThan(at.getTime());
      // Exactly one day, not zero and not two.
      expect(next.getTime() - at.getTime()).toBe(24 * 60 * 60 * 1000);
      at = next;
    }
  });

  it("keeps a Sunday-at-00:30 schedule on Sunday, which is Saturday in UTC", () => {
    /*
     * The weekday half of the same bug. The customer means the Lagos weekday; the instant is the
     * previous day in UTC, so a weekday computed from UTC parts sends it to the wrong day entirely.
     */
    const cadence = { frequency: "weekly" as const, executionDay: 7, executionHour: 0, executionMinute: 30 };
    const next = firstOccurrenceAtOrAfter(cadence, new Date(Date.UTC(2026, 0, 5, 12)));
    // 11 Jan 2026 is a Sunday in Lagos; 00:30 there is 23:30 UTC on Saturday the 10th.
    expect(next.toISOString()).toBe("2026-01-10T23:30:00.000Z");
    expect(next.getTime()).toBe(lagos(2026, 1, 11, 0, 30).getTime());
  });

  it("throws on an unusable HOUR rather than quietly debiting at midnight", () => {
    /*
     * The asymmetry is deliberate. There is no sensible default for "when should this debit happen",
     * so a corrupted hour is loud. A schedule that silently relocated itself to 00:00 would move
     * money at a time the customer never chose.
     */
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
    /*
     * The property a retry depends on. A process that crashed after debiting has to recompute this
     * from the schedule row alone and arrive at the same string, or the unique constraint it is
     * supposed to collide with never sees it.
     */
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
    /*
     * LOAD-BEARING. `uniq_vault_autofund_ref` is `WHERE gateway_transaction_reference LIKE
     * 'VAULT-AF-%'`, so changing this prefix silently removes the ledger-side duplicate guard for
     * every row written afterwards — the index would still exist and would cover nothing.
     */
    expect(autoFundReference(1, "X")).toMatch(/^VAULT-AF-/);
    expect(MIGRATION).toContain("LIKE 'VAULT-AF-%'");
  });

  it("gives every notification its own per-occurrence dedupe key", () => {
    const funded = autoFundDedupeKey(7, "20260105T0800", "funded");
    const short = autoFundDedupeKey(7, "20260105T0800", "insufficient");
    expect(funded).not.toBe(short);
    // Same occurrence twice must be the same key, or a retry notifies twice.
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
    /*
     * A worker down for two days would otherwise fire two days of daily occurrences in one pass.
     * Several debits landing together is indistinguishable from a bug to the person whose balance it
     * empties.
     */
    const scheduled = new Date("2026-01-05T08:00:00.000Z");
    const now = new Date(scheduled.getTime() + MAX_CATCHUP_MS + 1000);
    expect(isWithinCatchupWindow(scheduled, now)).toBe(false);
  });

  it("keeps the window longer than a deploy and shorter than a cadence", () => {
    // Long enough that an ordinary restart loses nothing; short enough that a day's outage does not
    // replay a day of daily schedules.
    expect(MAX_CATCHUP_MS).toBeGreaterThan(60 * 60 * 1000);
    expect(MAX_CATCHUP_MS).toBeLessThan(24 * 60 * 60 * 1000);
  });
});

describe("the end date is honoured against the scheduled instant", () => {
  it("still runs an occurrence that came due before the end date", () => {
    /*
     * Compared against `scheduledFor`, not `now`. The customer asked for funding up to a date; a
     * worker picking the last one up an hour late is not a reason to drop their final contribution.
     */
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

  it("caps the day of the month at 28, and says why", () => {
    expect(validateCadence({ frequency: "monthly", executionDay: 28, executionHour: 9 }).ok).toBe(true);
    const rejected = validateCadence({ frequency: "monthly", executionDay: 31, executionHour: 9 });
    expect(rejected.ok).toBe(false);
    /*
     * The message has to carry the reason. "1 to 28" alone looks arbitrary, and a customer who
     * wanted the 30th will read it as a bug rather than a decision.
     */
    if (!rejected.ok) expect(rejected.message).toMatch(/exists in every month/);
    expect(MAX_MONTHLY_DAY).toBe(28);
  });

  it("rejects a weekly day outside 1–7", () => {
    expect(validateCadence({ frequency: "weekly", executionDay: 0, executionHour: 9 }).ok).toBe(false);
    expect(validateCadence({ frequency: "weekly", executionDay: 8, executionHour: 9 }).ok).toBe(false);
  });

  it("rejects a missing day rather than defaulting one", () => {
    /*
     * Defaulting to Monday would confirm a schedule the customer did not ask for, and they would
     * only find out from a debit on the wrong day.
     */
    expect(validateCadence({ frequency: "weekly", executionHour: 9 }).ok).toBe(false);
    expect(validateCadence({ frequency: "monthly", executionHour: 9 }).ok).toBe(false);
  });

  it("rejects a day sent WITH a daily frequency instead of ignoring it", () => {
    // A caller that sent both has misunderstood something; silently dropping it confirms a schedule
    // that is not the one they asked for.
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
    /*
     * THE structural property. If the debit and the occurrence insert were in separate transactions,
     * a crash between them would leave a wallet debited with no occurrence recorded — and the next
     * pass would recompute the same key, find no row, and debit again.
     */
    const fn = ENGINE.slice(ENGINE.indexOf("export async function runOneOccurrence"));
    expect(fn).not.toBe("");
    expect(fn).toContain("db.transaction");
    const body = fn.slice(0, fn.indexOf("export async function claimDueScheduleIds"));
    // One transaction, not two.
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
    // Both inside the transaction body.
    expect(occurrenceAt).toBeLessThan(txCloseAt);
    expect(debitAt).toBeLessThan(txCloseAt);
  });

  it("guards the balance INSIDE the update statement, not with an if", () => {
    /*
     * A read-then-compare would be a TOCTOU race against a concurrent transfer: the balance can be
     * spent between the read and the write. Zero rows updated is how insufficiency must be detected,
     * which is the same construction `storage.debitWallet` uses.
     */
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
    /*
     * Under concurrency 23505 is the CORRECT outcome and the reason the constraint exists. Logging it
     * as a failure would train an operator to ignore the line that proves the guarantee works.
     */
    expect(ENGINE).toContain('=== "23505"');
    expect(ENGINE).toMatch(/if \(isUniqueViolation\(err\)\) return null;/);
  });

  it("writes the deterministic reference onto the ledger row", () => {
    // The second, independent duplicate guard — see `uniq_vault_autofund_ref`.
    const body = ENGINE.slice(ENGINE.indexOf("export async function runOneOccurrence"));
    expect(body).toMatch(/gatewayTransactionReference: autoFundReference\(/);
  });

  it("uses the shared kobo snapshot helper rather than its own arithmetic", () => {
    // `runningBalance` is what makes the before/after figures exact and consistent with every other
    // ledger row in the system.
    expect(ENGINE).toContain("runningBalance(debited[0].balance");
  });

  it("never partially funds", () => {
    /*
     * The requirement is all-or-nothing. There must be no path that reduces the amount to fit the
     * balance — a figure the customer never chose appearing in their budget is worse than a skipped
     * contribution they are told about.
     */
    const body = ENGINE.slice(ENGINE.indexOf("export async function runOneOccurrence"));
    expect(body).not.toMatch(/Math\.min\([^)]*balance/i);
    expect(body).not.toMatch(/partial/i);
    // The short path records and moves on; it does not debit.
    const shortPath = body.slice(body.indexOf("if (debited.length === 0)"));
    const nextUpdate = shortPath.indexOf("update(wallets)");
    expect(nextUpdate, "the insufficient-funds branch must not debit").toBe(-1);
  });

  it("leaves the schedule active after a shortfall, with no retry ladder", () => {
    /*
     * Deliberately unlike `subscriptions`, which retries because a merchant is owed money. Nobody is
     * owed anything here, and a retry an hour later would debit at a moment the customer did not
     * choose. The next cadence is the retry.
     */
    const body = ENGINE.slice(ENGINE.indexOf("export async function runOneOccurrence"));
    expect(body).not.toMatch(/nextRetryAt|retryCount|dunning/i);
    const shortPath = body.slice(body.indexOf("status: OCCURRENCE_INSUFFICIENT"));
    expect(shortPath.slice(0, 900)).toContain("nextRunAt");
  });
});

describe("a cancelled vault can never be funded", () => {
  it("re-reads the vault under a row lock inside the money transaction", () => {
    /*
     * The requirement is explicit: a queued occurrence must not fund a cancelled vault. Checking at
     * claim time only would leave a window as wide as one iteration of the loop, and the customer
     * cancelling is exactly the transaction that must not interleave with this one.
     */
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
    // And re-checks it is still due, so an edit that moved the date is respected.
    expect(body).toMatch(/schedule\.nextRunAt\.getTime\(\) > now\.getTime\(\)/);
  });

  it("stops the schedule in the same transaction that closes the vault", () => {
    /*
     * Not what makes the guarantee true — the engine's check above does that — but what stops the
     * system lying: without it the customer sees a next funding date on a vault that no longer
     * exists, and the worker re-decides the same skip for ever.
     */
    const fn = STORAGE.slice(STORAGE.indexOf("async withdrawFromVault"));
    const call = fn.indexOf("deactivateSchedulesForVault");
    expect(call).toBeGreaterThan(-1);
    // Inside the transaction, i.e. before the function returns its result.
    expect(call).toBeLessThan(fn.indexOf("return { vault: updated"));
  });

  it("stops PAUSED schedules as well as active ones", () => {
    // A paused schedule on a closed vault is a resume button that would debit into nothing.
    const fn = ENGINE.slice(ENGINE.indexOf("export async function deactivateSchedulesForVault"));
    expect(fn).toContain("<> ${AUTOFUND_CANCELLED}");
    expect(fn).not.toMatch(/eq\(vaultAutoFundSchedules\.status, AUTOFUND_ACTIVE\)/);
  });

  it("gives the schedule back PAUSED when a withdrawal is cancelled", () => {
    /*
     * The vault is restored, so the schedule comes back — but paused, not active. Resuming automatic
     * debits on an inference, at the moment a customer is reversing a decision about their money,
     * would be the system choosing to spend for them.
     */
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
    /*
     * Copied from `migrate_idempotency.ts`, for its reason: an idempotency constraint that silently
     * failed to apply leaves the feature looking configured while providing nothing, and the symptom
     * is a customer debited twice. Everything else in this migration is non-fatal; this is not.
     */
    expect(MIGRATION).toContain("vault_autofund_occurrence_once");
    expect(MIGRATION).toMatch(/CREATE UNIQUE INDEX/i);
    expect(MIGRATION).toMatch(/throw new Error\([\s\S]{0,200}is missing/);
    expect(MIGRATION).toMatch(/throw new Error\([\s\S]{0,200}NOT UNIQUE/);
  });

  it("allows only one live schedule per vault", () => {
    // Two live schedules would double every debit and neither would look wrong on its own.
    expect(MIGRATION).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS vault_autofund_one_live_per_vault[\s\S]{0,200}WHERE status IN \('active', 'paused'\)/,
    );
  });

  it("pins the day range, the amount and the statuses in CHECK constraints", () => {
    /*
     * As well as in the validator. The validator gives the customer a sentence; these stop a row
     * written by a future admin tool, a fixture or a manual UPDATE from silently ceasing to fire in
     * February.
     */
    expect(MIGRATION).toContain("BETWEEN 1 AND 28");
    expect(MIGRATION).toContain("BETWEEN 1 AND 7");
    expect(MIGRATION).toContain("amount_kobo > 0");
    expect(MIGRATION).toContain("status IN ('active', 'paused', 'cancelled')");
  });

  it("makes a funded occurrence impossible without its ledger row", () => {
    // The invariant behind the audit trail: funded money always has a transaction proving it.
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
    expect(app).toMatch(/scheduleCronJob\(\s*"vault-auto-fund"/);
    expect(app).toContain("runDueAutoFunding()");
  });

  it("polls often enough to honour the minute the customer picked", () => {
    /*
     * An hourly pass would fund a 09:00 schedule at anywhere up to 09:59. The interval IS the
     * granularity of the promise, and the query behind it is one indexed read.
     */
    const app = read("app.ts");
    const at = app.indexOf('scheduleCronJob("vault-auto-fund"');
    expect(at).toBeGreaterThan(-1);
    expect(app.slice(at, at + 120)).toContain("5 * 60_000");
  });

  it("claims with SKIP LOCKED so replicas cannot both do one occurrence", () => {
    // There is no advisory lock or leader election anywhere in this repo; safety is in the SQL.
    expect(ENGINE).toContain('.for("update", { skipLocked: true })');
  });

  it("contains a failure to one schedule", () => {
    // One customer's schedule failing must not end the pass for everybody else's.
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
    /*
     * `notifyUser`'s own docblock requires this. A push that fails is a customer who has to open the
     * app; a debit rolled back because a push failed is a budget that silently stopped working.
     */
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
    /*
     * A PLAIN `:action`, not the inline-regex `:action(pause|resume|cancel)` this once asserted.
     * That Express-4 syntax is a hard throw under Express 5's path-to-regexp 8, and it crashed the
     * server on boot — every deploy carrying it rolled back, so production sat on an old commit and
     * the auto-fund routes 404'd in production while present in the code. The valid actions are now
     * enforced in the handler; `route-paths-express5.test.ts` guards the whole class.
     */
    expect(ROUTES).toContain('"/api/vault/auto-fund/:id/:action"');
    expect(ROUTES, "the inline-regex form is an Express 5 boot crash").not.toContain(
      ":action(pause|resume|cancel)",
    );
  });

  it("requires the PIN to CREATE the mandate", () => {
    /*
     * Setting one up authorises an indefinite series of debits, which is a bigger decision than any
     * single transfer. Every occurrence afterwards runs on that one authorisation — demanding a PIN
     * per occurrence would mean the feature could not work while the customer was asleep.
     */
    const create = ROUTES.slice(ROUTES.indexOf('app.post(\n    "/api/vault/:id/auto-fund"'));
    expect(create.slice(0, 900)).toContain('requirePinForDebit(getUserId, "transfer")');
    expect(create.slice(0, 900)).toContain('idempotent("vault.autofund.create"');
  });

  it("does NOT require the PIN to stop one", () => {
    /*
     * Putting friction in front of stopping a debit is the one place it is actively harmful — the
     * same reasoning the payout-cancel route records for itself.
     */
    const action = ROUTES.slice(ROUTES.indexOf('"/api/vault/auto-fund/:id/:action"'));
    expect(action.slice(0, 400)).not.toContain("requirePinForDebit");
    expect(action.slice(0, 400)).not.toContain("requireNoLockout");
  });

  it("recomputes the next run on an edit instead of inheriting the old one", () => {
    /*
     * A customer moving a weekly debit from Monday to Friday must not have a Monday occurrence still
     * queued against the new schedule.
     */
    const patch = ROUTES.slice(ROUTES.indexOf('app.patch(\n    "/api/vault/auto-fund/:id"'));
    expect(patch.slice(0, 3000)).toContain("firstOccurrenceAtOrAfter");
  });

  it("never touches occurrence rows from an edit", () => {
    /*
     * "Changing a schedule must not mutate or replay historical occurrences." The occurrence table
     * has no UPDATE anywhere outside the engine's own inserts, which is what makes the audit trail
     * trustworthy.
     */
    expect(ROUTES).not.toMatch(/update\(vaultAutoFundOccurrences\)/);
    expect(ROUTES).not.toMatch(/delete\(vaultAutoFundOccurrences\)/);
    expect(ENGINE).not.toMatch(/update\(vaultAutoFundOccurrences\)/);
  });

  it("shows past occurrences even after the schedule is gone", () => {
    /*
     * Those rows are the audit trail for real debits. Hiding them behind the schedule's existence
     * would make past money disappear from the screen that explains it.
     */
    const get = ROUTES.slice(ROUTES.indexOf('app.get("/api/vault/:id/auto-fund"'));
    const block = get.slice(0, 2200);
    expect(block).toContain("from(vaultAutoFundOccurrences)");
    expect(block).toContain("schedule: schedule ?? null");
  });

  it("scopes every read and write to the owner in the WHERE clause", () => {
    /*
     * Not an `if` after the read. Somebody else's schedule must be indistinguishable from a missing
     * one, which is the construction `GET /api/vault/:id` already uses.
     */
    const get = ROUTES.slice(ROUTES.indexOf('app.get("/api/vault/:id/auto-fund"'));
    expect(get.slice(0, 1400)).toContain("eq(vaultAutoFundSchedules.userId, userId)");
    const patch = ROUTES.slice(ROUTES.indexOf('app.patch(\n    "/api/vault/auto-fund/:id"'));
    expect(patch.slice(0, 1800)).toContain("eq(vaultAutoFundSchedules.userId, userId)");
  });

  it("serves the rules instead of asking the client to hardcode them", () => {
    // A client that hardcodes 28 will not know to change when the server does.
    expect(ROUTES).toContain('app.get("/api/vault/auto-fund/limits"');
    expect(ROUTES).toContain("maxMonthlyDay: MAX_MONTHLY_DAY");
  });

  it("refuses to schedule funding for a closed vault at creation, not only at execution", () => {
    const create = ROUTES.slice(ROUTES.indexOf('app.post(\n    "/api/vault/:id/auto-fund"'));
    expect(create.slice(0, 4000)).toContain("eq(vaultSavings.isBroken, false)");
  });
});


/**
 * Cancelling somebody's automatic saving is told, and stopping it is confirmed.
 *
 * ## The report
 *
 * > "My vault auto save canceled."
 *
 * It was, and nothing had ever mentioned it. `deactivateSchedulesForVault` was silent on every
 * channel — it writes no occurrence row and returns no `AutoFundOutcome`, so `autoFundNotify`, which is
 * driven entirely by outcomes, could not see it. And `GET /api/vault/:id/auto-fund` filters cancelled
 * schedules out of its response, so the vault screen fell back to its empty state: "Move a set amount
 * into this vault on a schedule". It did not look stopped. It looked as though a schedule had never
 * existed.
 *
 * `autoFundNotify` recorded the reasoning for the silence: *"the customer closed the vault themselves
 * and already got the withdrawal confirmation."* Both halves are wrong.
 *
 *   · A withdrawal confirmation names an amount and a wallet. Nobody reads "₦2,000 is on its way" and
 *     concludes their monthly saving has ended.
 *   · They had not always chosen it. Until it was blocked, a ₦0.00 withdrawal — a live button on an
 *     empty vault, tappable by accident — took this exact path. Thirty minutes later the payout settled
 *     and even the one reinstatement path closed, leaving the schedule unrecoverable by any
 *     customer-facing action.
 *
 * Source assertions, matching the rest of this file.
 */
describe("a stopped schedule is announced", () => {
  /* `read` is this file's own helper, rooted at `src/`. Same as every other suite here. */
  /* The NOTIFY module: `autoFund.ts` is asserted elsewhere to contain no notifyUser at all. */
  const AUTOFUND = read("vault/autoFundNotify.ts");
  const STORAGE = read("storage.ts");
  const VAULT_SCREEN = fs.readFileSync(
    path.join(SRC, "..", "..", "pulsepay-mobile", "app", "vault-detail.tsx"),
    "utf8",
  );

  it("there is a notifier, and it says the money is safe", () => {
    expect(AUTOFUND).toContain("export async function notifySchedulesStopped");
    // The one thing a customer will want to know immediately.
    expect(AUTOFUND).toMatch(/Funds already deposited are not affected/);
  });

  it("says nothing when nothing was stopped", () => {
    // A vault with no schedule must not produce a notification about one.
    expect(AUTOFUND).toMatch(/if \(args\.stopped <= 0\) return;/);
  });

  it("dedupes on the VAULT, so stopping two schedules sends one message", () => {
    /*
     * `deactivateSchedulesForVault` stops active AND paused rows, so a vault can legitimately have two.
     * Two notifications for one closure reads as it having happened twice.
     */
    expect(AUTOFUND).toMatch(/dedupeKey: `vault-autofund-stopped:\$\{args\.vaultId\}`/);
  });

  it("is called from both paths that stop a schedule", () => {
    const calls = STORAGE.match(/void notifySchedulesStopped\(\{/g) ?? [];
    expect(calls).toHaveLength(2);
  });

  it("is called AFTER the transaction commits, not inside it", () => {
    /*
     * Inside the transaction it would hold a row lock across a queue write, and before the commit it
     * could announce a cancellation that then rolled back. Asserted by position: the notify must come
     * after the closing of the `db.transaction` block that captured the count.
     */
    for (const fn of ["withdrawFromVault", "closeEmptyVault"]) {
      const at = STORAGE.indexOf(`async ${fn}(`);
      expect(at, `${fn} not found`).toBeGreaterThan(-1);
      const body = STORAGE.slice(at, STORAGE.indexOf("\n  async ", at + 10));
      const captured = body.indexOf("stoppedSchedules = await deactivateSchedulesForVault");
      const notified = body.indexOf("void notifySchedulesStopped");
      expect(captured, `${fn} must capture the count`).toBeGreaterThan(-1);
      expect(notified, `${fn} must notify`).toBeGreaterThan(captured);
      // And the notify sits outside the transaction callback.
      expect(body.slice(captured, notified)).toContain("});");
    }
  });

  it("stopping automatic funding asks first, because it cannot be undone", () => {
    /*
     * Reported alongside: *"make sure there is a warning — right for vault, if mistakenly touch Stop."*
     * `cancelled` is terminal: the edit, pause and resume routes all refuse a cancelled row, and the
     * only reinstatement path applies to a schedule killed by a vault withdrawal, not one the customer
     * stopped. One mistaken tap ended a saving habit permanently.
     */
    expect(VAULT_SCREEN).toContain("const confirmStopAutoFund = ");
    expect(VAULT_SCREEN).toMatch(/onPress=\{confirmStopAutoFund\}/);
    expect(VAULT_SCREEN).toMatch(/Stop automatic funding\?/);
    // It states the consequence rather than just asking.
    expect(VAULT_SCREEN).toMatch(/cannot be restarted/);
  });

  it("does NOT confirm pause, which is reversible in one tap", () => {
    /*
     * Confirming everything is how customers learn to dismiss dialogs without reading them — which
     * costs exactly the protection this adds to Stop.
     */
    expect(VAULT_SCREEN).toMatch(/onPress=\{\(\) => void handleAutoFundAction\('pause'\)\}/);
  });
});
