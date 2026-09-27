import { describe, it, expect } from "vitest";

import { buildVaultsContext, describeCadence, MAX_CONTRIBUTIONS } from "../vaultContext.js";

const NOW = new Date("2026-09-27T09:00:00.000Z");

function vault(over: Record<string, unknown> = {}) {
  return {
    id: 1,
    name: "Rent",
    targetAmount: "500000.00",
    savedAmount: "120000.00",
    interestRate: "7.00",
    lockUntil: null,
    isLocked: false,
    isBroken: false,
    isCompleted: false,
    createdAt: new Date("2026-06-01T00:00:00.000Z"),
    ...over,
  } as any;
}

function schedule(over: Record<string, unknown> = {}) {
  return {
    id: 10,
    vaultId: 1,
    amountKobo: 1_000_000, // ₦10,000.00
    frequency: "weekly",
    executionDay: 5, // Friday
    executionHour: 9,
    executionMinute: 0,
    startDate: new Date("2026-07-03T08:00:00.000Z"),
    endDate: null,
    status: "active",
    nextRunAt: new Date("2026-10-02T08:00:00.000Z"),
    lastRunAt: new Date("2026-09-25T08:00:00.000Z"),
    cancelledReason: null,
    ...over,
  } as any;
}

function occurrence(over: Record<string, unknown> = {}) {
  return {
    vaultId: 1,
    scheduledFor: new Date("2026-09-25T08:00:00.000Z"),
    amountKobo: 1_000_000,
    status: "funded",
    skipReason: null,
    ...over,
  } as any;
}

const build = (over: Parameters<typeof buildVaultsContext>[0] | Record<string, unknown> = {}) =>
  buildVaultsContext({ vaults: [vault()], now: NOW, ...(over as any) });

describe("the cadence is described from the schedule columns", () => {
  it("names the weekday for a weekly schedule, using ISO numbering", () => {
    expect(describeCadence({ frequency: "weekly", executionDay: 1, executionHour: 9 })).toBe(
      "every Monday at 09:00",
    );
    expect(describeCadence({ frequency: "weekly", executionDay: 5, executionHour: 9 })).toBe(
      "every Friday at 09:00",
    );
    expect(describeCadence({ frequency: "weekly", executionDay: 7, executionHour: 18 })).toBe(
      "every Sunday at 18:00",
    );
  });

  it("describes a monthly schedule by day of month", () => {
    expect(describeCadence({ frequency: "monthly", executionDay: 1, executionHour: 7 })).toBe(
      "on the 1st of every month at 07:00",
    );
    expect(describeCadence({ frequency: "monthly", executionDay: 22, executionHour: 7 })).toBe(
      "on the 22nd of every month at 07:00",
    );
    expect(describeCadence({ frequency: "monthly", executionDay: 3, executionHour: 7 })).toBe(
      "on the 3rd of every month at 07:00",
    );
  });

  it("describes a daily schedule without a day", () => {
    expect(describeCadence({ frequency: "daily", executionHour: 6, executionMinute: 30 })).toBe(
      "every day at 06:30",
    );
  });

  it("pads the clock so a time is never ambiguous", () => {
    expect(describeCadence({ frequency: "daily", executionHour: 6, executionMinute: 5 })).toBe(
      "every day at 06:05",
    );
  });

  it("returns nothing rather than guessing when the columns do not establish a cadence", () => {
    expect(describeCadence({ frequency: "weekly", executionDay: null, executionHour: 9 })).toBe("");
    expect(describeCadence({ frequency: "weekly", executionDay: 9, executionHour: 9 })).toBe("");
    expect(describeCadence({ frequency: "monthly", executionDay: 31, executionHour: 9 })).toBe("");
    expect(describeCadence({ frequency: "quarterly", executionHour: 9 })).toBe("");
    expect(describeCadence({ frequency: null })).toBe("");
  });
});

describe("the Auto Fund schedule answers how much and how often", () => {
  it("carries amount, cadence and the next date", () => {
    const { vaults } = build({ schedules: [schedule()] });
    const auto = vaults[0]!.autoFund!;
    expect(auto.amount).toBe(10_000);
    expect(auto.cadence).toBe("every Friday at 09:00");
    expect(auto.frequency).toBe("weekly");
    expect(auto.nextRunOn).toBe("2026-10-02");
    expect(auto.lastRunOn).toBe("2026-09-25");
    expect(auto.startedOn).toBe("2026-07-03");
    expect(auto.status).toBe("active");
    expect(auto.willRun).toBe(true);
  });

  it("converts kobo to naira, because the schedule stores kobo", () => {
    const { vaults } = build({ schedules: [schedule({ amountKobo: 2_050_075 })] });
    expect(vaults[0]!.autoFund!.amount).toBe(20_500.75);
  });

  it("counts the days until the next contribution", () => {
    const { vaults } = build({ schedules: [schedule()] });
    expect(vaults[0]!.autoFund!.daysUntilNextRun).toBe(5);
  });

  it("says there is no schedule when there is none, rather than leaving it unknown", () => {
    const { vaults } = build({ schedules: [] });
    expect(vaults[0]!.autoFund).toBeNull();
  });

  it("does not promise a run for a paused schedule", () => {
    const { vaults } = build({ schedules: [schedule({ status: "paused" })] });
    const auto = vaults[0]!.autoFund!;
    expect(auto.status).toBe("paused");
    expect(auto.willRun).toBe(false);
    // The amount and cadence are still the customer's setting and remain answerable.
    expect(auto.amount).toBe(10_000);
    expect(auto.cadence).toBe("every Friday at 09:00");
  });

  it("does not promise a run for a cancelled schedule, whose nextRunAt is stale", () => {
    const { vaults } = build({
      schedules: [schedule({ status: "cancelled", cancelledReason: "vault_cancelled" })],
    });
    const auto = vaults[0]!.autoFund!;
    expect(auto.willRun).toBe(false);
    expect(auto.cancelledReason).toBe("vault_cancelled");
  });

  it("does not promise a run for a schedule whose next date has passed", () => {
    const { vaults } = build({
      schedules: [schedule({ nextRunAt: new Date("2026-09-01T08:00:00.000Z") })],
    });
    expect(vaults[0]!.autoFund!.willRun).toBe(false);
  });

  it("prefers the live schedule when a cancelled one also exists for the vault", () => {
    const { vaults } = build({
      schedules: [
        schedule({ id: 1, status: "cancelled", amountKobo: 500_000, executionDay: 5 }),
        schedule({ id: 2, status: "active", amountKobo: 1_000_000, executionDay: 1 }),
      ],
    });
    const auto = vaults[0]!.autoFund!;
    expect(auto.status).toBe("active");
    expect(auto.amount).toBe(10_000);
    expect(auto.cadence).toBe("every Monday at 09:00");
  });

  it("still reports a cancelled schedule when it is the only one, so history is answerable", () => {
    const { vaults } = build({ schedules: [schedule({ status: "cancelled" })] });
    expect(vaults[0]!.autoFund!.status).toBe("cancelled");
  });
});

describe("the current schedule is never inferred from the contribution history", () => {
  // The failure this guards: a customer who moved from ₦5,000 every Friday to ₦10,000 every
  // Monday has Friday contributions on record. Reading those would describe the arrangement
  // they just replaced.
  const movedFromFridayToMonday = {
    schedules: [schedule({ amountKobo: 1_000_000, executionDay: 1 })],
    occurrences: [
      occurrence({ scheduledFor: new Date("2026-09-04T08:00:00.000Z"), amountKobo: 500_000 }),
      occurrence({ scheduledFor: new Date("2026-09-11T08:00:00.000Z"), amountKobo: 500_000 }),
      occurrence({ scheduledFor: new Date("2026-09-18T08:00:00.000Z"), amountKobo: 500_000 }),
    ],
  };

  it("reports the schedule's amount and day, not the history's", () => {
    const { vaults } = build(movedFromFridayToMonday);
    const auto = vaults[0]!.autoFund!;
    expect(auto.amount).toBe(10_000);
    expect(auto.cadence).toBe("every Monday at 09:00");
  });

  it("keeps the old contributions available as history", () => {
    const { vaults } = build(movedFromFridayToMonday);
    expect(vaults[0]!.contributions).toHaveLength(3);
    expect(vaults[0]!.contributions.every((c) => c.amount === 5_000)).toBe(true);
  });

  it("keeps the two apart, so neither can be read as the other", () => {
    const { vaults } = build(movedFromFridayToMonday);
    const v = vaults[0]!;
    expect(v.autoFund!.amount).not.toBe(v.contributions[0]!.amount);
  });
});

describe("contribution history reports what happened, verbatim", () => {
  it("is newest first and capped", () => {
    const many = Array.from({ length: MAX_CONTRIBUTIONS + 4 }, (_, i) =>
      occurrence({ scheduledFor: new Date(2026, 0, i + 1) }),
    );
    const { vaults } = build({ occurrences: many });
    expect(vaults[0]!.contributions).toHaveLength(MAX_CONTRIBUTIONS);
    const dates = vaults[0]!.contributions.map((c) => c.date);
    expect([...dates].sort().reverse()).toEqual(dates);
  });

  it("distinguishes funded from a missed contribution", () => {
    const { vaults } = build({
      occurrences: [
        occurrence({ status: "funded" }),
        occurrence({
          status: "insufficient_funds",
          scheduledFor: new Date("2026-09-18T08:00:00.000Z"),
        }),
      ],
    });
    expect(vaults[0]!.fundedContributionCount).toBe(1);
    expect(vaults[0]!.missedContributionCount).toBe(1);
  });

  it("carries the reason a contribution was skipped", () => {
    const { vaults } = build({
      occurrences: [occurrence({ status: "skipped", skipReason: "vault_completed" })],
    });
    expect(vaults[0]!.contributions[0]!.skipReason).toBe("vault_completed");
  });

  it("counts every occurrence even when the listed history is capped", () => {
    const many = Array.from({ length: MAX_CONTRIBUTIONS + 4 }, (_, i) =>
      occurrence({ scheduledFor: new Date(2026, 0, i + 1), status: "funded" }),
    );
    const { vaults } = build({ occurrences: many });
    expect(vaults[0]!.fundedContributionCount).toBe(MAX_CONTRIBUTIONS + 4);
  });

  it("does not attribute another vault's occurrences", () => {
    const { vaults } = build({
      vaults: [vault({ id: 1 }), vault({ id: 2, name: "Car", savedAmount: "1000.00" })],
      occurrences: [occurrence({ vaultId: 2 })],
    });
    expect(vaults.find((v) => v.name === "Rent")!.contributions).toHaveLength(0);
    expect(vaults.find((v) => v.name === "Car")!.contributions).toHaveLength(1);
  });
});

describe("vault progress is arithmetic on the vault's own figures", () => {
  it("reports saved, target, remaining and progress", () => {
    const { vaults } = build();
    const v = vaults[0]!;
    expect(v.saved).toBe(120_000);
    expect(v.target).toBe(500_000);
    expect(v.remaining).toBe(380_000);
    expect(v.progressPercent).toBe(24);
  });

  it("does not report more than complete for an overfunded vault", () => {
    const { vaults } = build({
      vaults: [vault({ savedAmount: "700000.00", targetAmount: "500000.00" })],
    });
    expect(vaults[0]!.progressPercent).toBe(100);
    expect(vaults[0]!.remaining).toBe(0);
  });

  it("handles a vault with no target without dividing by zero", () => {
    const { vaults } = build({ vaults: [vault({ targetAmount: "0.00" })] });
    expect(vaults[0]!.progressPercent).toBe(0);
    expect(vaults[0]!.remaining).toBe(0);
  });

  it("marks state so a broken or completed vault is not described as still saving", () => {
    // The broken one carries a recent withdrawal date, because a vault withdrawn long ago is aged out
    // of this list entirely — see the ageing suite below.
    const { vaults } = build({
      vaults: [
        vault({ id: 1, savedAmount: "300000.00", isCompleted: true }),
        vault({
          id: 2,
          savedAmount: "200000.00",
          isBroken: true,
          closedAt: new Date(NOW.getTime() - 2 * 86_400_000),
        }),
        vault({ id: 3, savedAmount: "100000.00" }),
      ],
    });
    expect(vaults.map((v) => v.state)).toEqual(["completed", "broken", "saving"]);
  });

  it("carries the lock, because a locked vault is not spendable", () => {
    const { vaults } = build({
      vaults: [vault({ isLocked: true, lockUntil: new Date("2026-12-01T00:00:00.000Z") })],
    });
    expect(vaults[0]!.locked).toBe(true);
    expect(vaults[0]!.lockedUntil).toBe("2026-12-01");
  });

  it("orders vaults largest first, so a bare 'my vault' means the biggest one", () => {
    const { vaults } = build({
      vaults: [
        vault({ id: 1, name: "Small", savedAmount: "1000.00" }),
        vault({ id: 2, name: "Big", savedAmount: "900000.00" }),
      ],
    });
    expect(vaults.map((v) => v.name)).toEqual(["Big", "Small"]);
  });

  it("totals every vault, including completed and broken ones", () => {
    const ctx = build({
      vaults: [
        vault({ id: 1, savedAmount: "100000.00" }),
        vault({ id: 2, savedAmount: "50000.00", isCompleted: true }),
      ],
    });
    expect(ctx.totalSaved).toBe(150_000);
  });

  it("says plainly when there is no vault", () => {
    const ctx = build({ vaults: [] });
    expect(ctx.none).toBe(true);
    expect(ctx.vaults).toEqual([]);
    expect(ctx.totalSaved).toBe(0);
  });
});
