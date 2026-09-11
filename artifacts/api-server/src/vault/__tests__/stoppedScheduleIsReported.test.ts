/**
 * The read that hid a cancelled schedule from the customer who lost it.
 * ─────────────────────────────────────────────────────────────────────────────
 * `GET /api/vault/:id/auto-fund` selected the schedule with `status <> 'cancelled'` and returned
 * `schedule: null` when there was none. That is correct for the create path — a cancelled row must
 * not be presented as live, and the partial unique index deliberately lets cancelled rows accumulate
 * so a new schedule is not blocked — but it meant the response could not distinguish:
 *
 *   · this vault has never had a funding schedule
 *   · this vault HAD one and we stopped it, because the vault closed
 *
 * The mobile screen rendered the second as the first: *"Move a set amount into this vault on a
 * schedule, so you do not have to remember."* Reported as *"my vault auto save cancelled"*, found
 * while investigating a ₦0 withdrawal that had stopped a real schedule as a side effect.
 *
 * `cancelled` is terminal, so this was permanent, not a poll away from correcting itself.
 *
 * ## Why source text
 *
 * The rule lives in a route handler, and what has to hold is a set of choices about the SHAPE of the
 * response — that the extra read is scoped by user id, that it only runs when there is no live
 * schedule, that it carries no `id`. None of those is reachable from a unit boundary, and each fails
 * silently: a missing user-id predicate is a data leak that returns plausible data, and a stray `id`
 * is a 409 waiting for a customer to tap something.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROUTES = readFileSync(join(__dirname, "..", "..", "routes", "routes.ts"), "utf8");

/**
 * The `GET /api/vault/:id/auto-fund` handler, isolated.
 *
 * Sliced between the route registration and the next one, so an assertion cannot be satisfied by
 * something that happens to be true elsewhere in a 17,000-line file.
 */
const HANDLER = (() => {
  const start = ROUTES.indexOf('app.get("/api/vault/:id/auto-fund"');
  expect(start, "the auto-fund read route moved or was renamed").toBeGreaterThan(-1);
  const end = ROUTES.indexOf('app.post(\n    "/api/vault/:id/auto-fund"', start);
  expect(end, "could not find the end of the read handler").toBeGreaterThan(start);
  return ROUTES.slice(start, end);
})();

/** Comments quote the bug they describe, so negative assertions must ignore them. */
const codeOnly = (source: string): string =>
  source.replace(/^\s*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");

const HANDLER_CODE = codeOnly(HANDLER);

describe("the response can tell 'stopped' from 'never set up'", () => {
  it("sends a `stoppedSchedule` key alongside the live one", () => {
    expect(HANDLER_CODE).toContain("res.json({ schedule: schedule ?? null, stoppedSchedule, occurrences })");
  });

  it("still filters cancelled rows out of `schedule`", () => {
    /*
     * The original predicate stays. `schedule` is what the client uses to decide between creating and
     * editing, and a cancelled row appearing there would make the screen offer "Change" on a schedule
     * the edit route refuses — trading one wrong screen for another.
     */
    expect(HANDLER_CODE).toContain("${vaultAutoFundSchedules.status} <> ${AUTOFUND_CANCELLED}");
  });

  it("reads the cancelled row ONLY when there is no live schedule", () => {
    /*
     * A vault can hold any number of cancelled rows. Once a live one exists it is the answer, and a
     * stale "we stopped your old one" beside it is noise about a decision already superseded. Also
     * one fewer query on the common path.
     */
    expect(HANDLER_CODE).toMatch(/if \(!schedule\) \{[\s\S]*?AUTOFUND_CANCELLED/);
  });

  it("takes the most recent one", () => {
    // Several cancelled rows is normal. The one the customer is asking about is the last to end.
    expect(HANDLER_CODE).toContain("desc(vaultAutoFundSchedules.updatedAt)");
    expect(HANDLER_CODE).toMatch(/orderBy\(desc\(vaultAutoFundSchedules\.updatedAt\)\)\s*\n\s*\.limit\(1\)/);
  });
});

describe("ownership is in the WHERE, not in an `if` afterwards", () => {
  it("scopes the cancelled read by user id as well as vault id", () => {
    /*
     * The single most important assertion in this file. This is a NEW query against a table keyed by
     * vault, added to a handler whose existing read was already correctly scoped — the classic place
     * for a leak, because the new query looks like the old one and the missing predicate returns
     * plausible data rather than an error. Somebody else's vault must stay indistinguishable from a
     * missing one.
     */
    const cancelledRead = HANDLER_CODE.slice(HANDLER_CODE.indexOf("if (!schedule)"));
    expect(cancelledRead).toContain("eq(vaultAutoFundSchedules.vaultId, vaultId)");
    expect(cancelledRead).toContain("eq(vaultAutoFundSchedules.userId, userId)");
  });

  it("does not filter by ownership after the fact", () => {
    const cancelledRead = HANDLER_CODE.slice(HANDLER_CODE.indexOf("if (!schedule)"));
    expect(cancelledRead).not.toMatch(/stopped\.userId\s*[!=]==/);
  });
});

describe("what is sent, and what is deliberately withheld", () => {
  const payload = HANDLER_CODE.slice(
    HANDLER_CODE.indexOf("stoppedSchedule = {"),
    HANDLER_CODE.indexOf("res.json"),
  );

  it("carries the cadence, the reason and the instant", () => {
    for (const field of [
      "amountKobo",
      "frequency",
      "executionDay",
      "executionHour",
      "executionMinute",
      "cancelledReason",
      "stoppedAt",
    ]) {
      expect(payload, field).toContain(`${field}:`);
    }
  });

  it("sends no id and no status", () => {
    /*
     * The pause, resume and edit routes all refuse a cancelled schedule, so an id here would be an
     * identifier for actions that cannot succeed — the client would be one hopeful `onPress` away
     * from a 409. And `status` is redundant: everything in this object is cancelled by construction.
     */
    expect(payload).not.toMatch(/\bid:/);
    expect(payload).not.toMatch(/\bstatus:/);
  });

  it("uses the same key name as the live row for the amount, so one client converter covers both", () => {
    // `amount` holding kobo is how a screen ends up rendering ₦500,000 as ₦50,000,000.
    expect(payload).toContain("amountKobo: stopped.amountKobo");
    expect(payload).not.toMatch(/amount: stopped\.amountKobo/);
  });
});
