/**
 * Vault early-break penalty tests.
 *
 * Two properties matter here, and they are different in kind.
 *
 * ARITHMETIC — the penalty is a fraction of customer money, so rounding is not a
 * cosmetic concern. Every figure is asserted to 2dp and the three amounts are
 * asserted to reconcile (saved = penalty + payout) rather than merely to look
 * plausible individually.
 *
 * ONE SOURCE FOR THE RATE — the 2.5% figure previously appeared in three
 * unrelated places: the code that charges it, and two AI prompts that quote it to
 * customers. Those drifting apart means the assistant mis-sells the product. The
 * tests below read the prompt text and assert the rate in it is derived, not
 * typed, so re-hardcoding it fails CI.
 *
 * The rate itself is intentionally unchanged from what production already
 * charges; these tests pin it so a change has to be deliberate.
 */

import { describe, it, expect } from "vitest";
import {
  VAULT_EARLY_BREAK_PENALTY_RATE,
  VAULT_EARLY_BREAK_PENALTY_LABEL,
  quoteVaultBreak,
  penaltyNote,
} from "../policy";

const HOUR = 60 * 60 * 1000;
const future = new Date(Date.now() + 24 * HOUR);
const past = new Date(Date.now() - 24 * HOUR);

describe("the rate", () => {
  it("is the 2.5% production already charges, not a new invention", () => {
    expect(VAULT_EARLY_BREAK_PENALTY_RATE).toBe(0.025);
  });

  it("renders as a label without trailing zeros", () => {
    expect(VAULT_EARLY_BREAK_PENALTY_LABEL).toBe("2.5%");
  });
});

describe("quoting an early break", () => {
  it("withholds the penalty and pays out the remainder", () => {
    const q = quoteVaultBreak({ savedAmount: "10000.00", isLocked: true, lockUntil: future });
    expect(q.isEarlyBreak).toBe(true);
    expect(q.penalty).toBe(250);
    expect(q.payout).toBe(9750);
  });

  it("always reconciles: saved = penalty + payout", () => {
    // Rounding each of three figures independently is how money goes missing by
    // a kobo at a time.
    for (const amount of ["10000.00", "333.33", "99.99", "1", "7777.77", "0.03"]) {
      const q = quoteVaultBreak({ savedAmount: amount, isLocked: true, lockUntil: future });
      expect(q.penalty + q.payout).toBeCloseTo(q.saved, 2);
    }
  });

  it("keeps every figure to 2 decimal places", () => {
    const q = quoteVaultBreak({ savedAmount: "333.33", isLocked: true, lockUntil: future });
    for (const v of [q.saved, q.penalty, q.payout]) {
      expect(v).toBe(parseFloat(v.toFixed(2)));
    }
  });

  it("reports the rate it used, so callers never restate it", () => {
    const q = quoteVaultBreak({ savedAmount: 1000, isLocked: true, lockUntil: future });
    expect(q.penaltyRate).toBe(VAULT_EARLY_BREAK_PENALTY_RATE);
  });
});

describe("quoting a withdrawal that is not an early break", () => {
  it("charges nothing once the lock has matured", () => {
    const q = quoteVaultBreak({ savedAmount: "10000.00", isLocked: true, lockUntil: past });
    expect(q.isEarlyBreak).toBe(false);
    expect(q.penalty).toBe(0);
    expect(q.payout).toBe(10000);
  });

  it("charges nothing on a vault that was never locked", () => {
    const q = quoteVaultBreak({ savedAmount: "5000.00", isLocked: false, lockUntil: null });
    expect(q.penalty).toBe(0);
    expect(q.payout).toBe(5000);
  });

  it("charges nothing when isLocked is set but there is no lockUntil date", () => {
    // Defensive: a locked flag with no expiry is bad data, and guessing that it
    // means "locked forever" would charge a penalty we cannot justify.
    const q = quoteVaultBreak({ savedAmount: "5000.00", isLocked: true, lockUntil: null });
    expect(q.isEarlyBreak).toBe(false);
    expect(q.penalty).toBe(0);
  });

  it("treats an empty vault as a zero payout rather than NaN", () => {
    const q = quoteVaultBreak({ savedAmount: "0.00", isLocked: true, lockUntil: future });
    expect(q.saved).toBe(0);
    expect(q.penalty).toBe(0);
    expect(q.payout).toBe(0);
  });
});

describe("the preview and the charge cannot disagree", () => {
  it("returns identical figures for the same vault state", () => {
    // The preview endpoint and storage.withdrawFromVault both call this function.
    // This test exists to state that requirement explicitly: if someone later
    // gives the preview its own calculation, the duplication is the bug.
    const input = { savedAmount: "12345.67", isLocked: true, lockUntil: future } as const;
    const preview = quoteVaultBreak(input);
    const charge = quoteVaultBreak(input);
    expect(preview).toEqual(charge);
  });

  it("is stable across a `now` boundary only where the lock actually expires", () => {
    const lockUntil = new Date(Date.now() + HOUR);
    const before = quoteVaultBreak({ savedAmount: 1000, isLocked: true, lockUntil, now: new Date(Date.now()) });
    const after = quoteVaultBreak({ savedAmount: 1000, isLocked: true, lockUntil, now: new Date(Date.now() + 2 * HOUR) });
    expect(before.penalty).toBe(25);
    expect(after.penalty).toBe(0);
  });
});

describe("the ledger note", () => {
  it("names the vault and the rate, so the statement line is self-explanatory", () => {
    // The customer used to see a single net credit with nothing accounting for
    // the difference. This note is the row that explains it.
    const q = quoteVaultBreak({ savedAmount: 10000, isLocked: true, lockUntil: future });
    const note = penaltyNote("Rent Fund", q);
    expect(note).toContain("Rent Fund");
    expect(note).toContain("2.5%");
  });
});

describe("the web UI cannot silently diverge from the charged rate", () => {
  it("quotes the confirmation figure from the server, not from a local rate", async () => {
    // The withdrawal screen used to recompute the penalty from its own
    // `PENALTY_RATE = 0.025`. That is the number the customer reads before
    // agreeing, so a client/server divergence means confirming one figure and
    // being charged another.
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(
      path.join(__dirname, "..", "..", "..", "..", "pulsepay-web", "src", "pages", "Vault.tsx"),
      "utf8",
    );

    // No client-side arithmetic deriving a penalty from a rate.
    expect(src).not.toMatch(/PENALTY_RATE\s*=/);
    expect(src).not.toMatch(/saved\s*\*\s*0?\.\d+/);
    // The payout shown must come from the server quote.
    expect(src).toContain("withdraw-preview");
  });

  it("keeps the one remaining piece of static copy in step with the policy module", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(
      path.join(__dirname, "..", "..", "..", "..", "pulsepay-web", "src", "pages", "Vault.tsx"),
      "utf8",
    );
    const declared = src.match(/EARLY_BREAK_RATE_COPY\s*=\s*"([^"]+)"/);
    expect(declared).not.toBeNull();
    expect(declared![1]).toBe(VAULT_EARLY_BREAK_PENALTY_LABEL);
  });
});

describe("the AI prompts quote the same rate that is charged", () => {
  it("derives the rate from the policy module instead of hardcoding it", async () => {
    // A prompt saying 2.5% while the ledger deducts something else is
    // mis-selling. Reading the source is the only way to assert the value is
    // interpolated rather than typed.
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(
      path.join(__dirname, "..", "..", "ai", "prompts", "general.ts"),
      "utf8",
    );

    expect(src).toContain("VAULT_EARLY_BREAK_PENALTY_LABEL");
    // No bare percentage literal describing the early-withdrawal fee.
    const hardcoded = src.match(/\d+(\.\d+)?%\s*early-withdrawal fee/g);
    expect(hardcoded).toBeNull();
  });

  it("actually renders the rate into the prompt text", async () => {
    const { buildGeneralSystemPrompt } = await import("../../ai/prompts/general");
    const prompt = buildGeneralSystemPrompt({});
    expect(prompt).toContain("2.5% early-withdrawal fee");
    // And the placeholder must not leak through unrendered.
    expect(prompt).not.toContain("VAULT_EARLY_BREAK_PENALTY_LABEL");
    expect(prompt).not.toContain("${");
  });
});
