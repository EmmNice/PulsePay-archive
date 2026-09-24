import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROUTES = readFileSync(join(__dirname, "..", "..", "routes", "routes.ts"), "utf8");

const HANDLER = (() => {
  const start = ROUTES.indexOf('app.get("/api/vault/:id/auto-fund"');
  expect(start, "the auto-fund read route moved or was renamed").toBeGreaterThan(-1);
  const end = ROUTES.indexOf('app.post(\n    "/api/vault/:id/auto-fund"', start);
  expect(end, "could not find the end of the read handler").toBeGreaterThan(start);
  return ROUTES.slice(start, end);
})();

const codeOnly = (source: string): string =>
  source.replace(/^\s*\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");

const HANDLER_CODE = codeOnly(HANDLER);

describe("the response can tell 'stopped' from 'never set up'", () => {
  it("sends a `stoppedSchedule` key alongside the live one", () => {
    expect(HANDLER_CODE).toContain("res.json({ schedule: schedule ?? null, stoppedSchedule, occurrences })");
  });

  it("still filters cancelled rows out of `schedule`", () => {
    expect(HANDLER_CODE).toContain("${vaultAutoFundSchedules.status} <> ${AUTOFUND_CANCELLED}");
  });

  it("reads the cancelled row ONLY when there is no live schedule", () => {
    expect(HANDLER_CODE).toMatch(/if \(!schedule\) \{[\s\S]*?AUTOFUND_CANCELLED/);
  });

  it("takes the most recent one", () => {
    expect(HANDLER_CODE).toContain("desc(vaultAutoFundSchedules.updatedAt)");
    expect(HANDLER_CODE).toMatch(/orderBy\(desc\(vaultAutoFundSchedules\.updatedAt\)\)\s*\n\s*\.limit\(1\)/);
  });
});

describe("ownership is in the WHERE, not in an `if` afterwards", () => {
  it("scopes the cancelled read by user id as well as vault id", () => {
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
    expect(payload).not.toMatch(/\bid:/);
    expect(payload).not.toMatch(/\bstatus:/);
  });

  it("uses the same key name as the live row for the amount, so one client converter covers both", () => {
    expect(payload).toContain("amountKobo: stopped.amountKobo");
    expect(payload).not.toMatch(/amount: stopped\.amountKobo/);
  });
});
