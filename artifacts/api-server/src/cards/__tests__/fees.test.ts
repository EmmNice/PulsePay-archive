/**
 * Card fee and non-payment lifecycle tests.
 *
 * ## The defects these pin
 *
 * 1. NO ISSUANCE FEE EXISTED. Every card ever created was free, against a spec
 *    pricing them at $3 USD / ₦2,000 NGN.
 * 2. MAINTENANCE WAS DOUBLE. The cron charged exactly $1 against a spec of $0.50.
 *    (The confirmed price is now $1.50 — see the pricing test below.)
 * 3. NGN CARDS WERE BILLED a dollar-denominated maintenance fee, because the
 *    cron's query had no currency filter.
 * 4. THE FX RATE WAS A STALE SIXTH COPY (hardcoded 1600) while card funding used
 *    an operator-editable setting defaulting to 1650.
 * 5. THE NSF SCHEDULE ADVANCED ONE STEP PER CRON RUN, so "day 30" arrived after
 *    five real days while the emails promised 30. And because the freeze step
 *    removed the card from the cron's `status='active'` query, the terminate step
 *    was UNREACHABLE — cards stalled frozen forever.
 *
 * The schedule tests below are the important ones: they assert elapsed-day
 * behaviour and the reachability of termination, which is what the old
 * implementation got wrong in a way no unit test would have caught.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";
const schema = await import("@workspace/db");

const client = new PGlite();
const testDb = drizzle(client, { schema });

vi.mock("../../db", () => ({
  get db() {
    return testDb;
  },
  pool: {},
}));

const fees = await import("../fees");

const DAY = 24 * 60 * 60 * 1000;

beforeAll(async () => {
  await client.exec(`
    CREATE TABLE card_settings (
      id serial PRIMARY KEY,
      key text NOT NULL UNIQUE,
      value text NOT NULL,
      description text,
      updated_at timestamp DEFAULT now(),
      updated_by text
    );
  `);
});

afterAll(async () => {
  await client.close();
});

// ── Prices ──────────────────────────────────────────────────────────────────

describe("prices match the spec", () => {
  it("charges $3 to issue a USD card", () => {
    expect(fees.CARD_ISSUANCE_FEE_USD).toBe(3);
  });

  it("charges ₦2,000 to issue an NGN card", () => {
    expect(fees.CARD_ISSUANCE_FEE_NGN).toBe(2_000);
  });

  it("charges $1.50 per maintenance cycle", () => {
    // Confirmed customer-facing price, 2026-08-31. Previously $0.50.
    //
    // This is PulsePay's price to the customer, not the provider's cost to PulsePay —
    // Swerv bills its own monthly figure per active card, and the margin between the
    // two is a business matter that deliberately does not live in fees.ts.
    expect(fees.CARD_MAINTENANCE_FEE_USD).toBe(1.5);
  });

  it("bills on 30-day cycles", () => {
    expect(fees.MAINTENANCE_CYCLE_DAYS).toBe(30);
  });
});

describe("only USD cards attract a maintenance fee", () => {
  it("excludes NGN cards", () => {
    // The old cron selected every active card with no currency filter and billed
    // NGN cards a fee defined in dollars.
    expect(fees.attractsMaintenanceFee("NGN")).toBe(false);
    expect(fees.attractsMaintenanceFee("ngn")).toBe(false);
  });

  it("includes USD cards, and treats a missing currency as USD", () => {
    expect(fees.attractsMaintenanceFee("USD")).toBe(true);
    expect(fees.attractsMaintenanceFee(null)).toBe(true);
    expect(fees.attractsMaintenanceFee(undefined)).toBe(true);
  });
});

// ── FX ──────────────────────────────────────────────────────────────────────

describe("FX comes from the operator-controlled setting, not a hardcoded rate", () => {
  it("reads fx_base_rate from card_settings", async () => {
    await client.exec(`DELETE FROM card_settings;
      INSERT INTO card_settings (key, value) VALUES ('fx_base_rate', '1750');`);
    expect(await fees.ngnPerUsd(testDb as any)).toBe(1750);
  });

  it("prices maintenance at the operator's rate", async () => {
    await client.exec(`DELETE FROM card_settings;
      INSERT INTO card_settings (key, value) VALUES ('fx_base_rate', '1800');`);
    // $1.50 * 1800
    expect(await fees.maintenanceFeeNgn(testDb as any)).toBe(2700);
  });

  it("does NOT apply the customer FX markup to our own fee", async () => {
    // fx_markup_rate is our spread on a customer's conversion. Applying it to our
    // own price would be marking up our own product.
    await client.exec(`DELETE FROM card_settings;
      INSERT INTO card_settings (key, value) VALUES ('fx_base_rate','1600'), ('fx_markup_rate','0.5');`);
    expect(await fees.maintenanceFeeNgn(testDb as any)).toBe(2400); // 1.5 * 1600, no markup
  });

  it("falls back to a sane default when nothing is configured", async () => {
    await client.exec(`DELETE FROM card_settings;`);
    delete process.env.NGN_USD_RATE;
    expect(await fees.ngnPerUsd(testDb as any)).toBe(fees.FALLBACK_NGN_PER_USD);
    expect(fees.FALLBACK_NGN_PER_USD).toBe(1650);
  });

  it("ignores a non-numeric or non-positive configured rate rather than charging zero", async () => {
    // A fee of ₦0 or NaN would silently stop billing altogether.
    await client.exec(`DELETE FROM card_settings;
      INSERT INTO card_settings (key, value) VALUES ('fx_base_rate','not-a-number');`);
    expect(await fees.ngnPerUsd(testDb as any)).toBe(fees.FALLBACK_NGN_PER_USD);

    await client.exec(`DELETE FROM card_settings;
      INSERT INTO card_settings (key, value) VALUES ('fx_base_rate','0');`);
    expect(await fees.ngnPerUsd(testDb as any)).toBe(fees.FALLBACK_NGN_PER_USD);
  });
});

describe("issuance pricing", () => {
  it("converts the USD price at the current rate", async () => {
    await client.exec(`DELETE FROM card_settings;
      INSERT INTO card_settings (key, value) VALUES ('fx_base_rate', '1700');`);
    expect(await fees.issuanceFeeNgn(testDb as any, "USD")).toBe(5_100); // $3 * 1700
  });

  it("prices an NGN card in naira, so FX movement does not change it", async () => {
    await client.exec(`DELETE FROM card_settings;
      INSERT INTO card_settings (key, value) VALUES ('fx_base_rate', '9999');`);
    expect(await fees.issuanceFeeNgn(testDb as any, "NGN")).toBe(2_000);
  });
});

// ── Billing cycles ──────────────────────────────────────────────────────────

describe("billing cycles", () => {
  const now = new Date("2026-06-01T12:00:00Z");

  it("charges nothing during the free first 30 days", () => {
    for (const age of [0, 1, 15, 29]) {
      const info = fees.cycleInfo(new Date(now.getTime() - age * DAY), now);
      expect(info.isBillable).toBe(false);
      expect(info.cycle).toBe(0);
    }
  });

  it("starts billing on day 30", () => {
    const info = fees.cycleInfo(new Date(now.getTime() - 30 * DAY), now);
    expect(info.isBillable).toBe(true);
    expect(info.cycle).toBe(1);
    expect(info.daysOverdue).toBe(0);
  });

  it("anchors cycles to creation, so paying late does not delay future cycles", () => {
    // A card 65 days old is in cycle 2, whose fee fell due at day 60 — five days
    // ago — regardless of when the cycle-1 fee was actually paid.
    const info = fees.cycleInfo(new Date(now.getTime() - 65 * DAY), now);
    expect(info.cycle).toBe(2);
    expect(info.daysOverdue).toBe(5);
  });

  it("treats a cycle as charged only once payment lands on or after its due date", () => {
    const dueAt = new Date("2026-06-01T00:00:00Z");
    expect(fees.isCycleAlreadyCharged(null, dueAt)).toBe(false);
    expect(fees.isCycleAlreadyCharged(new Date("2026-05-31T23:59:00Z"), dueAt)).toBe(false);
    expect(fees.isCycleAlreadyCharged(dueAt, dueAt)).toBe(true);
    expect(fees.isCycleAlreadyCharged(new Date("2026-06-02T00:00:00Z"), dueAt)).toBe(true);
  });
});

// ── The non-payment schedule ────────────────────────────────────────────────

describe("the non-payment schedule is measured in real days", () => {
  it("terminates at day 10, not after five cron runs", () => {
    expect(fees.NSF_TERMINATION_DAY).toBe(10);
    expect(fees.nsfStageFor(10)).toBe("terminate");
  });

  it("warns at day 7, a full 3 days before termination", () => {
    // The brief requires the customer be warned ~3 days ahead. Asserting the gap
    // rather than the literal day means the requirement survives a schedule change.
    expect(fees.NSF_FINAL_WARNING_DAY).toBe(7);
    expect(fees.NSF_WARNING_LEAD_DAYS).toBeGreaterThanOrEqual(3);
    expect(fees.nsfStageFor(7)).toBe("final_warning");
  });

  it("walks the stages in order as real days pass", () => {
    expect(fees.nsfStageFor(0)).toBe("notice");
    expect(fees.nsfStageFor(1)).toBe("notice");
    expect(fees.nsfStageFor(2)).toBe("notice");
    expect(fees.nsfStageFor(3)).toBe("reminder");
    expect(fees.nsfStageFor(6)).toBe("reminder");
    expect(fees.nsfStageFor(7)).toBe("final_warning");
    expect(fees.nsfStageFor(9)).toBe("final_warning");
    expect(fees.nsfStageFor(10)).toBe("terminate");
  });

  it("jumps straight to the correct stage if runs were missed", () => {
    // The old pipeline advanced exactly one step per run, so an outage meant a
    // card crawled through stages days late. Stage is now derived from elapsed
    // time, so a card 12 days overdue terminates on the next run.
    expect(fees.nsfStageFor(12)).toBe("terminate");
    expect(fees.nsfStageFor(365)).toBe("terminate");
  });

  it("returns no stage before the fee is due", () => {
    expect(fees.nsfStageFor(-1)).toBeNull();
    expect(fees.nsfStageFor(NaN)).toBeNull();
  });

  it("counts down to termination truthfully, and never below zero", () => {
    expect(fees.daysUntilTermination(0)).toBe(10);
    expect(fees.daysUntilTermination(7)).toBe(3);
    expect(fees.daysUntilTermination(9)).toBe(1);
    expect(fees.daysUntilTermination(10)).toBe(0);
    expect(fees.daysUntilTermination(99)).toBe(0);
  });
});

describe("termination is reachable", () => {
  it("keeps frozen cards in scope for the maintenance run", () => {
    // THE bug: the escalation froze the card, and the cron only selected
    // status='active', so the frozen card was never looked at again and the
    // terminate branch was dead code. Cards stalled frozen indefinitely.
    expect(fees.MAINTENANCE_ELIGIBLE_STATUSES).toContain("frozen");
    expect(fees.MAINTENANCE_ELIGIBLE_STATUSES).toContain("active");
  });

  it("excludes terminated cards, which are genuinely final", () => {
    expect(fees.MAINTENANCE_ELIGIBLE_STATUSES).not.toContain("terminated");
  });

  it("freezes strictly before it terminates, so freezing cannot skip termination", () => {
    const freeze = fees.NSF_SCHEDULE.find((s) => s.stage === "final_warning")!.day;
    const terminate = fees.NSF_SCHEDULE.find((s) => s.stage === "terminate")!.day;
    expect(freeze).toBeLessThan(terminate);
  });
});

describe("stage encoding prevents repeated warnings", () => {
  it("gives every stage a distinct, increasing marker", () => {
    // nsfDay records the last stage announced. Duplicate or non-monotonic values
    // would either re-send an email daily or skip one.
    const days = fees.NSF_SCHEDULE.map((s) => fees.nsfDayForStage(s.stage));
    expect(new Set(days).size).toBe(days.length);
    expect([...days].sort((a, b) => a - b)).toEqual(days);
  });

  it("never encodes a stage as 0, which is the not-in-arrears marker", () => {
    // A stage stored as 0 would be indistinguishable from "paid up", so the
    // customer would be re-notified every single day.
    for (const { stage } of fees.NSF_SCHEDULE) {
      expect(fees.nsfDayForStage(stage)).toBeGreaterThan(0);
    }
  });
});
