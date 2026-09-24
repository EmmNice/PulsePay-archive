import { describe, expect, it } from "vitest";

import {
  PAYOUT_CANCELLED,
  PAYOUT_CREDITED,
  PAYOUT_FAILED,
  PAYOUT_PENDING,
  VAULT_PAYOUT_HOLD_MINUTES,
  isCancellable,
  isDue,
  minutesRemaining,
  payoutAvailableAt,
} from "../payoutPolicy";

const T0 = new Date("2026-09-04T12:00:00.000Z");
const at = (minutesFromT0: number) => new Date(T0.getTime() + minutesFromT0 * 60_000);

describe("the hold length", () => {
  it("is thirty minutes, stated once", () => {
    expect(VAULT_PAYOUT_HOLD_MINUTES).toBe(30);
  });

  it("puts availableAt exactly that far ahead of the request", () => {
    expect(payoutAvailableAt(T0).toISOString()).toBe(at(30).toISOString());
  });

  it("does not mutate the date it was given", () => {
    const requested = new Date(T0);
    payoutAvailableAt(requested);
    expect(requested.toISOString()).toBe(T0.toISOString());
  });
});

describe("whether a payout can still be called back", () => {
  const pending = { status: PAYOUT_PENDING, availableAt: at(30) };

  it("can be cancelled the moment it is requested", () => {
    expect(isCancellable(pending, T0)).toBe(true);
  });

  it("can be cancelled one minute before it lands", () => {
    expect(isCancellable(pending, at(29))).toBe(true);
  });

  it("cannot be cancelled once availableAt has arrived", () => {
    expect(isCancellable(pending, at(30))).toBe(false);
  });

  it("STAYS cancellable while a late settlement job has not run", () => {
    const late = { status: PAYOUT_PENDING, availableAt: at(30) };
    expect(isDue(late, at(200))).toBe(true);
    expect(late.status).toBe(PAYOUT_PENDING);
  });

  it.each([
    [PAYOUT_CREDITED, "the money is already in the wallet"],
    [PAYOUT_CANCELLED, "it has already been called back"],
    [PAYOUT_FAILED, "it needs an operator, not a cancel button"],
  ])("cannot cancel a %s payout — %s", (status, _why) => {
    expect(isCancellable({ status, availableAt: at(30) }, T0)).toBe(false);
  });

  it("refuses to cancel a payout with no availableAt rather than assuming one", () => {
    expect(isCancellable({ status: PAYOUT_PENDING, availableAt: null }, T0)).toBe(false);
    expect(isCancellable({ status: PAYOUT_PENDING, availableAt: "not a date" }, T0)).toBe(false);
  });

  it("accepts the ISO string a JSON payload would carry", () => {
    expect(isCancellable({ status: PAYOUT_PENDING, availableAt: at(30).toISOString() }, T0)).toBe(true);
  });
});

describe("whether a payout is due to be credited", () => {
  it("is not due during the hold", () => {
    expect(isDue({ status: PAYOUT_PENDING, availableAt: at(30) }, at(29))).toBe(false);
  });

  it("is due at the boundary and after it", () => {
    expect(isDue({ status: PAYOUT_PENDING, availableAt: at(30) }, at(30))).toBe(true);
    expect(isDue({ status: PAYOUT_PENDING, availableAt: at(30) }, at(31))).toBe(true);
  });

  it.each([PAYOUT_CREDITED, PAYOUT_CANCELLED, PAYOUT_FAILED])(
    "never re-credits a %s payout",
    (status) => {
      expect(isDue({ status, availableAt: at(30) }, at(60))).toBe(false);
    },
  );
});

describe("the countdown shown to the customer", () => {
  it("reads 30 at the moment of request", () => {
    expect(minutesRemaining(at(30), T0)).toBe(30);
  });

  it("rounds UP, so it never says 0 while money is still held", () => {
    expect(minutesRemaining(at(30), new Date(at(30).getTime() - 10_000))).toBe(1);
  });

  it("floors at zero once the time has passed rather than going negative", () => {
    expect(minutesRemaining(at(30), at(45))).toBe(0);
  });

  it("returns zero for a missing or unparseable time instead of NaN", () => {
    expect(minutesRemaining(null, T0)).toBe(0);
    expect(minutesRemaining("tomorrow", T0)).toBe(0);
  });
});
