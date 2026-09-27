import { describe, it, expect } from "vitest";

import {
  buildSubscriptionsContext,
  normaliseSubscriptionState,
} from "../subscriptionContext.js";

const NOW = new Date("2026-09-27T09:00:00.000Z");
const MONTH_END = new Date("2026-10-01T00:00:00.000Z");

function sub(over: Record<string, unknown> = {}) {
  return {
    name: "Netflix",
    amount: "7500.00",
    frequency: "monthly",
    nextPaymentDate: new Date("2026-09-29T00:00:00.000Z"),
    isActive: true,
    status: "ACTIVE",
    pausedAt: null,
    createdAt: new Date("2026-03-01T00:00:00.000Z"),
    ...over,
  } as any;
}

const build = (subscriptions: any[]) =>
  buildSubscriptionsContext({ subscriptions, now: NOW, monthEnd: MONTH_END });

describe("every lifecycle state survives, because they mean different things", () => {
  it("normalises the status column without inventing a default", () => {
    expect(normaliseSubscriptionState("ACTIVE")).toBe("active");
    expect(normaliseSubscriptionState("PAST_DUE")).toBe("past_due");
    expect(normaliseSubscriptionState("PAUSED")).toBe("paused");
    expect(normaliseSubscriptionState("SUSPENDED")).toBe("suspended");
    expect(normaliseSubscriptionState("CANCELLED")).toBe("cancelled");
  });

  it("marks a state it has not been taught about as unknown rather than guessing", () => {
    expect(normaliseSubscriptionState("DUNNING")).toBe("unknown");
    expect(normaliseSubscriptionState(null)).toBe("unknown");
    expect(normaliseSubscriptionState("")).toBe("unknown");
  });

  it("keeps a cancelled subscription in the register", () => {
    // The previous read dropped these entirely, so Fin could not tell a customer that what they
    // stopped still exists.
    const { entries } = build([sub({ status: "CANCELLED", isActive: false })]);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.state).toBe("cancelled");
  });

  it("keeps a suspended subscription in the register", () => {
    const { entries } = build([sub({ status: "SUSPENDED", isActive: false })]);
    expect(entries[0]!.state).toBe("suspended");
  });
});

describe("paused and suspended are not the same thing", () => {
  it("treats a pause as the customer's own choice, with the date it happened", () => {
    const { entries } = build([
      sub({
        status: "PAUSED",
        isActive: false,
        pausedAt: new Date("2026-09-10T00:00:00.000Z"),
      }),
    ]);
    expect(entries[0]!.state).toBe("paused");
    expect(entries[0]!.billing).toBe(false);
    expect(entries[0]!.pausedOn).toBe("2026-09-10");
  });

  it("does not collapse suspended into paused", () => {
    const paused = build([sub({ status: "PAUSED", isActive: false })]).entries[0]!;
    const suspended = build([sub({ status: "SUSPENDED", isActive: false })]).entries[0]!;
    expect(paused.state).not.toBe(suspended.state);
    // Both stop billing; the difference is who decided, and that must stay visible.
    expect(paused.billing).toBe(false);
    expect(suspended.billing).toBe(false);
  });
});

describe("billing is derived from the state, not from isActive alone", () => {
  it("counts active as billing", () => {
    expect(build([sub()]).entries[0]!.billing).toBe(true);
  });

  it("counts past due as still billing, because money is still expected", () => {
    const { entries } = build([sub({ status: "PAST_DUE" })]);
    expect(entries[0]!.state).toBe("past_due");
    expect(entries[0]!.billing).toBe(true);
  });

  it("treats an unrecognised state as billing when isActive agrees", () => {
    // Failing safe: a state this code has not been taught about must not silently hide a live
    // debit by being reported as stopped.
    const { entries } = build([sub({ status: "DUNNING", isActive: true })]);
    expect(entries[0]!.state).toBe("unknown");
    expect(entries[0]!.billing).toBe(true);
  });

  it("treats an unrecognised inactive state as stopped", () => {
    const { entries } = build([sub({ status: "DUNNING", isActive: false })]);
    expect(entries[0]!.billing).toBe(false);
  });

  it("gives no next payment date for something that has stopped", () => {
    // A cancelled row keeps a stale nextPaymentDate. Quoting it would promise a debit that
    // will never happen.
    const { entries } = build([
      sub({ status: "CANCELLED", isActive: false, nextPaymentDate: new Date("2026-09-29") }),
    ]);
    expect(entries[0]!.nextPaymentOn).toBeNull();
    expect(entries[0]!.daysUntilNextPayment).toBeNull();
  });

  it("reports the next payment date for something that is billing", () => {
    const { entries } = build([sub()]);
    expect(entries[0]!.nextPaymentOn).toBe("2026-09-29");
    expect(entries[0]!.daysUntilNextPayment).toBe(2);
  });

  it("reports an overdue payment as negative days rather than hiding it", () => {
    const { entries } = build([
      sub({ status: "PAST_DUE", nextPaymentDate: new Date("2026-09-20T00:00:00.000Z") }),
    ]);
    expect(entries[0]!.daysUntilNextPayment).toBe(-7);
  });
});

describe("what is scheduled for the rest of the month", () => {
  it("sums the billing subscriptions due before the month ends", () => {
    const ctx = build([
      sub({ name: "Netflix", amount: "7500.00" }),
      sub({ name: "Spotify", amount: "2500.00" }),
    ]);
    expect(ctx.scheduledRestOfMonth).toBe(10_000);
    expect(ctx.scheduledRestOfMonthCount).toBe(2);
  });

  it("excludes a payment falling after the month ends", () => {
    const ctx = build([
      sub({ name: "Netflix", amount: "7500.00" }),
      sub({ name: "Gym", amount: "20000.00", nextPaymentDate: new Date("2026-10-15") }),
    ]);
    expect(ctx.scheduledRestOfMonth).toBe(7_500);
    expect(ctx.scheduledRestOfMonthCount).toBe(1);
  });

  it("excludes anything that has stopped billing", () => {
    const ctx = build([
      sub({ name: "Netflix", amount: "7500.00" }),
      sub({ name: "Old", amount: "5000.00", status: "CANCELLED", isActive: false }),
      sub({ name: "Paused", amount: "3000.00", status: "PAUSED", isActive: false }),
    ]);
    expect(ctx.scheduledRestOfMonth).toBe(7_500);
  });

  it("flags that a weekly subscription may bill again inside the month", () => {
    // next_payment_date is the only date on record, so the total counts one payment each. Saying
    // so is the difference between an honest figure and an understated one.
    const ctx = build([sub({ frequency: "weekly", amount: "2000.00" })]);
    expect(ctx.scheduledRestOfMonth).toBe(2_000);
    expect(ctx.repeatsWithinMonth).toBe(true);
  });

  it("does not raise that flag for monthly subscriptions", () => {
    expect(build([sub()]).repeatsWithinMonth).toBe(false);
  });

  it("reports zero when nothing is due before month end", () => {
    const ctx = build([sub({ nextPaymentDate: new Date("2026-11-05") })]);
    expect(ctx.scheduledRestOfMonth).toBe(0);
    expect(ctx.scheduledRestOfMonthCount).toBe(0);
  });
});

describe("the register as a whole", () => {
  it("counts what is billing against what has stopped", () => {
    const ctx = build([
      sub({ name: "A" }),
      sub({ name: "B", status: "PAST_DUE" }),
      sub({ name: "C", status: "PAUSED", isActive: false }),
      sub({ name: "D", status: "CANCELLED", isActive: false }),
      sub({ name: "E", status: "SUSPENDED", isActive: false }),
    ]);
    expect(ctx.billingCount).toBe(2);
    expect(ctx.stoppedCount).toBe(3);
  });

  it("puts billing subscriptions first, soonest due first", () => {
    const ctx = build([
      sub({ name: "Stopped", status: "CANCELLED", isActive: false }),
      sub({ name: "Later", nextPaymentDate: new Date("2026-09-30") }),
      sub({ name: "Sooner", nextPaymentDate: new Date("2026-09-28") }),
    ]);
    expect(ctx.entries.map((e) => e.name)).toEqual(["Sooner", "Later", "Stopped"]);
  });

  it("says plainly when there are none", () => {
    const ctx = build([]);
    expect(ctx.none).toBe(true);
    expect(ctx.entries).toEqual([]);
    expect(ctx.scheduledRestOfMonth).toBe(0);
  });

  it("names an unnamed subscription without inventing one", () => {
    expect(build([sub({ name: null })]).entries[0]!.name).toBe("Subscription");
  });
});
