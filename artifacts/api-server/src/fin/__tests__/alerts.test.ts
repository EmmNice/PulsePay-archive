import { describe, it, expect } from "vitest";

import {
  decideAlert,
  isQuietHour,
  lagosHour,
  MAX_ALERTS_PER_WEEK,
  MIN_HOURS_BETWEEN_ALERTS,
  ALERT_PRIORITY,
  type AlertCandidate,
  type AlertHistory,
} from "../alertPolicy.js";
import {
  evaluateAlerts,
  SPIKE_MULTIPLE,
  SPIKE_MINIMUM_INCREASE,
  type AlertState,
} from "../alertRules.js";
import type { BudgetProgress } from "../budgets.js";
import type { GoalProgress } from "../goals.js";

const NOON = new Date("2026-08-20T11:00:00Z");
const HOUR = 3_600_000;

function candidate(over: Partial<AlertCandidate> = {}): AlertCandidate {
  return {
    rule: "budget_over",
    dedupeKey: "airtime:2026-08",
    title: "t",
    body: "b",
    route: "/fin",
    ...over,
  };
}

function history(over: Partial<AlertHistory> = {}): AlertHistory {
  return { sentInLastWeek: 0, lastSentAt: null, alreadyReported: new Set(), ...over };
}

function budget(over: Partial<BudgetProgress> = {}): BudgetProgress {
  return {
    id: 1,
    category: "airtime",
    label: "Airtime",
    limit: 10_000,
    spent: 5_000,
    remaining: 5_000,
    share: 0.5,
    state: "under",
    daysLeftInMonth: 11,
    ...over,
  };
}

function goal(over: Partial<GoalProgress> = {}): GoalProgress {
  return {
    id: 1,
    name: "Rent",
    target: 100_000,
    targetDate: null,
    vaultId: 3,
    achievedAt: null,
    saved: 40_000,
    remaining: 60_000,
    share: 0.4,
    linkBroken: false,
    monthsRemaining: null,
    plan: null,
    ...over,
  };
}

function state(over: Partial<AlertState> = {}): AlertState {
  return {
    balance: 50_000,
    budgets: [],
    goals: [],
    commitments: [],
    thisMonthByCategory: new Map(),
    lastMonthByCategory: new Map(),
    ...over,
  };
}

describe("only one thing is sent, however many are true", () => {
  it("sends exactly one when five rules fire at once", () => {
    const all = ALERT_PRIORITY.map((rule, i) =>
      candidate({ rule, dedupeKey: `k${i}` }),
    );
    const decision = decideAlert(all, history(), NOON);
    expect(decision.reason).toBe("sending");
    expect(decision.send).not.toBeNull();
  });

  it("sends the most urgent one, not the first evaluated", () => {
    const decision = decideAlert(
      [
        candidate({ rule: "category_spike", dedupeKey: "a" }),
        candidate({ rule: "budget_approaching", dedupeKey: "b" }),
        candidate({ rule: "commitment_unaffordable", dedupeKey: "c" }),
      ],
      history(),
      NOON,
    );
    expect(decision.send!.rule).toBe("commitment_unaffordable");
  });

  it("does not queue the ones it did not send", () => {
    const decision = decideAlert(
      [candidate({ rule: "budget_over", dedupeKey: "a" }), candidate({ rule: "budget_over", dedupeKey: "b" })],
      history(),
      NOON,
    );
    expect(decision.send).not.toBeNull();
    expect(Object.keys(decision)).toEqual(["send", "reason"]);
  });
});

describe("the caps", () => {
  it("stops at three in a rolling week", () => {
    expect(MAX_ALERTS_PER_WEEK).toBe(3);
    const decision = decideAlert([candidate()], history({ sentInLastWeek: 3 }), NOON);
    expect(decision.send).toBeNull();
    expect(decision.reason).toBe("weekly-cap");
  });

  it("allows the third but not the fourth", () => {
    expect(decideAlert([candidate()], history({ sentInLastWeek: 2 }), NOON).send).not.toBeNull();
    expect(decideAlert([candidate()], history({ sentInLastWeek: 3 }), NOON).send).toBeNull();
  });

  it("keeps at least twenty hours between two alerts", () => {
    expect(MIN_HOURS_BETWEEN_ALERTS).toBe(20);
    const tooSoon = decideAlert(
      [candidate()],
      history({ lastSentAt: new Date(NOON.getTime() - 4 * HOUR) }),
      NOON,
    );
    expect(tooSoon.reason).toBe("too-soon");

    const longEnough = decideAlert(
      [candidate()],
      history({ lastSentAt: new Date(NOON.getTime() - 21 * HOUR) }),
      NOON,
    );
    expect(longEnough.reason).toBe("sending");
  });

  it("cannot exceed the cap however many times the sweep runs", () => {
    let sent: Date[] = [];
    for (let hour = 0; hour < 24 * 14; hour += 1) {
      const now = new Date(NOON.getTime() + hour * HOUR);
      const weekStart = now.getTime() - 7 * 24 * HOUR;
      const decision = decideAlert(
        [candidate({ dedupeKey: `situation-${hour}` })],
        {
          sentInLastWeek: sent.filter((d) => d.getTime() >= weekStart).length,
          lastSentAt: sent.length ? sent[sent.length - 1]! : null,
          alreadyReported: new Set(),
        },
        now,
      );
      if (decision.send) sent.push(now);
    }

    expect(sent.length).toBeLessThanOrEqual(6);
    for (let i = 1; i < sent.length; i += 1) {
      const gap = (sent[i]!.getTime() - sent[i - 1]!.getTime()) / HOUR;
      expect(gap).toBeGreaterThanOrEqual(MIN_HOURS_BETWEEN_ALERTS);
    }
    for (const at of sent) expect(isQuietHour(at)).toBe(false);
  });
});

describe("quiet hours", () => {
  it("knows the hour in Lagos", () => {
    expect(lagosHour(new Date("2026-08-20T00:00:00Z"))).toBe(1);
    expect(lagosHour(new Date("2026-08-20T23:00:00Z"))).toBe(0);
    expect(lagosHour(new Date("2026-08-20T11:00:00Z"))).toBe(12);
  });

  it("sends nothing between 21:00 and 08:00", () => {
    for (const utcHour of [20, 21, 22, 23, 0, 1, 2, 3, 4, 5, 6]) {
      const at = new Date(Date.UTC(2026, 7, 20, utcHour, 30));
      expect(isQuietHour(at), `${utcHour}:30 UTC`).toBe(true);
      expect(decideAlert([candidate()], history(), at).reason).toBe("quiet-hours");
    }
  });

  it("sends during the day", () => {
    for (const utcHour of [7, 9, 12, 15, 19]) {
      const at = new Date(Date.UTC(2026, 7, 20, utcHour, 30));
      expect(isQuietHour(at), `${utcHour}:30 UTC`).toBe(false);
    }
  });

  it("defers rather than dropping, so an overnight situation is still told in the morning", () => {
    const night = new Date("2026-08-20T23:00:00Z");
    const morning = new Date("2026-08-21T08:00:00Z");
    const situation = [candidate({ dedupeKey: "overnight" })];
    expect(decideAlert(situation, history(), night).send).toBeNull();
    expect(decideAlert(situation, history(), morning).send).not.toBeNull();
  });
});

describe("a situation is reported once, not while it persists", () => {
  it("does not repeat something already reported", () => {
    const decision = decideAlert(
      [candidate({ rule: "budget_over", dedupeKey: "airtime:2026-08" })],
      history({ alreadyReported: new Set(["budget_over:airtime:2026-08"]) }),
      NOON,
    );
    expect(decision.send).toBeNull();
    expect(decision.reason).toBe("already-reported");
  });

  it("does not let a stale situation block a new one", () => {
    const decision = decideAlert(
      [
        candidate({ rule: "budget_over", dedupeKey: "old" }),
        candidate({ rule: "goal_reached", dedupeKey: "new" }),
      ],
      history({ alreadyReported: new Set(["budget_over:old"]) }),
      NOON,
    );
    expect(decision.send!.dedupeKey).toBe("new");
  });

  it("distinguishes having nothing to say from having said it already", () => {
    expect(decideAlert([], history(), NOON).reason).toBe("nothing-to-say");
    expect(
      decideAlert([candidate()], history({ alreadyReported: new Set(["budget_over:airtime:2026-08"]) }), NOON)
        .reason,
    ).toBe("already-reported");
  });
});

describe("a scheduled payment is only worth mentioning when it will fail", () => {
  const due = (daysAway: number, amount: number) => ({
    name: "Netflix",
    amount,
    frequency: "monthly",
    dueOn: "2026-08-23",
    daysAway,
    status: "ACTIVE",
  });

  it("says nothing when the balance covers it", () => {
    const alerts = evaluateAlerts(state({ balance: 50_000, commitments: [due(2, 7_500)] }), NOON);
    expect(alerts).toEqual([]);
  });

  it("warns when it is short, with the shortfall", () => {
    const alerts = evaluateAlerts(state({ balance: 5_000, commitments: [due(2, 7_500)] }), NOON);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.rule).toBe("commitment_unaffordable");
    expect(alerts[0]!.body).toContain("₦2,500.00 short");
    expect(alerts[0]!.body).toContain("due in 2 days");
  });

  it("ignores anything further out than the horizon", () => {
    expect(evaluateAlerts(state({ balance: 0, commitments: [due(30, 7_500)] }), NOON)).toEqual([]);
  });

  it("reports an overdue payment as overdue", () => {
    const alerts = evaluateAlerts(state({ balance: 0, commitments: [due(-2, 7_500)] }), NOON);
    expect(alerts[0]!.body).toContain("was due 2 days ago");
  });
});

describe("budget alerts", () => {
  it("reports a budget that has been passed, with the overspend and the time left", () => {
    const alerts = evaluateAlerts(
      state({ budgets: [budget({ spent: 14_000, remaining: -4_000, share: 1.4, state: "over" })] }),
      NOON,
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.rule).toBe("budget_over");
    expect(alerts[0]!.body).toContain("₦4,000.00 over");
    expect(alerts[0]!.body).toContain("11 days left");
  });

  it("warns when a budget is nearly used", () => {
    const alerts = evaluateAlerts(
      state({ budgets: [budget({ spent: 8_500, remaining: 1_500, share: 0.85, state: "approaching" })] }),
      NOON,
    );
    expect(alerts[0]!.rule).toBe("budget_approaching");
  });

  it("does not warn about a nearly-used budget in the last days of the month", () => {
    const alerts = evaluateAlerts(
      state({
        budgets: [budget({ spent: 8_500, remaining: 1_500, share: 0.85, state: "approaching", daysLeftInMonth: 2 })],
      }),
      NOON,
    );
    expect(alerts).toEqual([]);
  });

  it("keys a budget alert per month, so it is not repeated all month", () => {
    const alerts = evaluateAlerts(
      state({ budgets: [budget({ state: "over", spent: 20_000, remaining: -10_000 })] }),
      NOON,
    );
    expect(alerts[0]!.dedupeKey).toBe("airtime:2026-08");
  });
});

describe("a goal reached", () => {
  it("is worth saying, once", () => {
    const alerts = evaluateAlerts(state({ goals: [goal({ saved: 100_000 })] }), NOON);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.rule).toBe("goal_reached");
    expect(alerts[0]!.dedupeKey).toBe("goal:1");
  });

  it("is not repeated once recorded", () => {
    const alerts = evaluateAlerts(
      state({ goals: [goal({ saved: 100_000, achievedAt: new Date().toISOString() })] }),
      NOON,
    );
    expect(alerts).toEqual([]);
  });

  it("is not claimed for a goal nothing is tracking", () => {
    const alerts = evaluateAlerts(state({ goals: [goal({ saved: null, vaultId: null })] }), NOON);
    expect(alerts).toEqual([]);
  });
});

describe("a category spike has to be a spike", () => {
  it("needs both a multiple and a material increase", () => {
    expect(SPIKE_MULTIPLE).toBe(1.5);
    expect(SPIKE_MINIMUM_INCREASE).toBe(15_000);
  });

  it("reports a real rise", () => {
    const alerts = evaluateAlerts(
      state({
        thisMonthByCategory: new Map([["transfers", 90_000]]),
        lastMonthByCategory: new Map([["transfers", 40_000]]),
      }),
      NOON,
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.rule).toBe("category_spike");
    expect(alerts[0]!.body).toContain("125% more");
  });

  it("ignores a large proportional rise in a small number", () => {
    const alerts = evaluateAlerts(
      state({
        thisMonthByCategory: new Map([["airtime", 900]]),
        lastMonthByCategory: new Map([["airtime", 400]]),
      }),
      NOON,
    );
    expect(alerts).toEqual([]);
  });

  it("ignores a large rise that is not a large multiple", () => {
    const alerts = evaluateAlerts(
      state({
        thisMonthByCategory: new Map([["transfers", 520_000]]),
        lastMonthByCategory: new Map([["transfers", 500_000]]),
      }),
      NOON,
    );
    expect(alerts).toEqual([]);
  });

  it("says nothing when there is no previous month to compare with", () => {
    const alerts = evaluateAlerts(
      state({
        thisMonthByCategory: new Map([["cable", 40_000]]),
        lastMonthByCategory: new Map(),
      }),
      NOON,
    );
    expect(alerts).toEqual([]);
  });

  it("names the category the way a customer would say it", () => {
    const alerts = evaluateAlerts(
      state({
        thisMonthByCategory: new Map([["cable", 60_000]]),
        lastMonthByCategory: new Map([["cable", 20_000]]),
      }),
      NOON,
    );
    expect(alerts[0]!.title).toContain("Cable TV");
    expect(alerts[0]!.title).not.toContain("cable ");
  });
});

describe("a quiet month produces nothing at all", () => {
  it("says nothing about an ordinary customer", () => {
    const alerts = evaluateAlerts(
      state({
        balance: 120_000,
        budgets: [budget({ spent: 4_000, remaining: 6_000, share: 0.4 })],
        goals: [goal()],
        commitments: [
          { name: "Netflix", amount: 7_500, frequency: "monthly", dueOn: "2026-08-23", daysAway: 3, status: "ACTIVE" },
        ],
        thisMonthByCategory: new Map([["airtime", 4_000], ["transfers", 52_000]]),
        lastMonthByCategory: new Map([["airtime", 3_800], ["transfers", 48_000]]),
      }),
      NOON,
    );
    expect(alerts).toEqual([]);
  });
});
