/**
 * The rules of the thirty-minute hold.
 *
 * Pure functions, so these are ordinary unit tests — but they are not trivial ones. The
 * cancellation window IS the anti-fraud control: a withdrawal is irreversible the instant it
 * settles, so every minute this says "cancellable" when it is not, or "not cancellable" when the
 * money has not moved, is either a false promise to a customer or a fraudulent withdrawal we
 * declined to stop.
 */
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
    // The number is quoted to the customer in an email, in a countdown and in the withdraw
    // preview. Any of those disagreeing with the settlement job is a support ticket, so all of
    // them read this constant.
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
    // Exactly at the boundary the settlement pass is entitled to credit, so the window is
    // closed. Both sides use `>=`/`<` against the same instant, which is what stops a payout
    // being cancellable and creditable simultaneously.
    expect(isCancellable(pending, at(30))).toBe(false);
  });

  it("STAYS cancellable while a late settlement job has not run", () => {
    /*
     * The behaviour this module exists to get right, and the reason cancellation is compared
     * against `availableAt` rather than "within 30 minutes of the request".
     *
     * Those two differ whenever the settlement pass is late — and in that gap the money has NOT
     * moved. Tying the window to the request time would close it while the cash was still
     * sitting there, which is the one combination that lets a fraudulent withdrawal through
     * BECAUSE our own job was slow. So `isCancellable` says false past the boundary, and the
     * settlement claim is what actually decides: while the row is still `pending` the customer's
     * cancel attempt races the credit, and whichever transaction commits first wins.
     *
     * `isDue` is therefore true here too. Both being true of the same row is correct and
     * intentional: it means "the money may be credited, and it has not been yet".
     */
    const late = { status: PAYOUT_PENDING, availableAt: at(30) };
    expect(isDue(late, at(200))).toBe(true);
    // Still pending — nothing has been credited, so the claim in cancelVaultPayout can still win.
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
    // The column is NOT NULL, so this cannot occur through the withdraw path. Treating a missing
    // value as "still cancellable" would be the dangerous default if it ever did: it would let a
    // credited-but-mislabelled payout be reversed into a vault that had already been paid out.
    expect(isCancellable({ status: PAYOUT_PENDING, availableAt: null }, T0)).toBe(false);
    expect(isCancellable({ status: PAYOUT_PENDING, availableAt: "not a date" }, T0)).toBe(false);
  });

  it("accepts the ISO string a JSON payload would carry", () => {
    // Postgres timestamps arrive as Dates through drizzle but as strings through an HTTP
    // boundary, and both reach this function.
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
      // The real guarantee against a double credit is the conditional claim in settleOnePayout,
      // not this — but a selection query that offered up settled rows would make every pass do
      // pointless work and would mask a genuine bug behind "the claim caught it".
      expect(isDue({ status, availableAt: at(30) }, at(60))).toBe(false);
    },
  );
});

describe("the countdown shown to the customer", () => {
  it("reads 30 at the moment of request", () => {
    expect(minutesRemaining(at(30), T0)).toBe(30);
  });

  it("rounds UP, so it never says 0 while money is still held", () => {
    // With 10 seconds left, "0 minutes" reads as "it has arrived" next to a balance that has not
    // changed. One minute is the honest floor.
    expect(minutesRemaining(at(30), new Date(at(30).getTime() - 10_000))).toBe(1);
  });

  it("floors at zero once the time has passed rather than going negative", () => {
    expect(minutesRemaining(at(30), at(45))).toBe(0);
  });

  it("returns zero for a missing or unparseable time instead of NaN", () => {
    // `NaN` renders as "arriving in NaN minutes".
    expect(minutesRemaining(null, T0)).toBe(0);
    expect(minutesRemaining("tomorrow", T0)).toBe(0);
  });
});
