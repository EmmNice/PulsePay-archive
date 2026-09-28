// A Vault pays nothing, and Fin must never suggest otherwise.
//
// ## What went wrong
//
// `vault_savings.interest_rate` was written as "7.00" on every Vault created. Nothing in the product
// ever accrued or credited it — there is no accrual job, no settlement path, no ledger entry for
// vault interest anywhere. But the rate was sent to Fin in each Vault's record and the prompt told it
// to "quote that rate", so customers were told their Vault carried 7% a year and would never have
// received a naira of it.
//
// The app's own Vault screen has always said the opposite, in as many words: "No interest, no returns
// — the lock is the point." Fin was the only surface making the promise, and it was making it
// confidently, with a number, about money.
//
// ## Why the rate is removed rather than forbidden
//
// An instruction not to mention a figure is weaker than not having the figure. The rate is no longer
// selected, no longer sent, and is written as zero — so there is nothing for the model to quote even
// if a future prompt edit invites it.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { buildVaultsContext } from "../vaultContext.js";

const SRC = (...p: string[]) => readFileSync(join(__dirname, "..", "..", ...p), "utf8");

describe("the prompt does not promise a return", () => {
  const prompt = SRC("ai", "prompts", "fin.ts");

  it("never tells Fin to quote an interest rate", () => {
    expect(prompt).not.toMatch(/quote that rate/i);
    expect(prompt).not.toMatch(/A Vault carries an interest rate/i);
  });

  it("states plainly that a Vault pays nothing", () => {
    expect(prompt).toMatch(/NO INTEREST/);
    expect(prompt).toMatch(/no interest, no yield, no return/i);
  });

  it("keeps saying what a Vault is not", () => {
    // The paragraph that already forbade calling it an investment. The old INTEREST paragraph
    // contradicted this one, in the same prompt, a few lines apart.
    expect(prompt).toMatch(/not an investment account/i);
    expect(prompt).toMatch(/do not promise a return/i);
  });

  it("still tells the truth about the things that ARE real", () => {
    // The early-break fee and the hold window are genuine product terms, interpolated from the
    // constants. Removing the interest lie must not take the true facts with it.
    expect(prompt).toMatch(/broken BEFORE its lock date costs/i);
    expect(prompt).toMatch(/WITHDRAWING IS NOT INSTANT/);
  });
});

describe("no rate reaches the model", () => {
  it("is not read out of the database for Fin", () => {
    expect(SRC("fin", "dataAccess.ts")).not.toContain("interestRate");
  });

  it("is not in the Vault records Fin is given", () => {
    expect(SRC("fin", "vaultContext.ts")).not.toContain("interestRatePercent");
  });

  it("is absent from a built Vault record, not merely zero in it", () => {
    // Zero would still be a rate, and a model shown `interestRatePercent: 0` may still reach for the
    // topic. The field should not exist at all. The fixture deliberately carries the old "7.00" to
    // prove the value is dropped rather than passed through.
    const ctx = buildVaultsContext({
      vaults: [
        {
          id: 1,
          name: "Rent",
          savedAmount: "6000.00",
          targetAmount: "120000.00",
          interestRate: "7.00",
          isLocked: true,
          lockUntil: new Date("2027-01-01T00:00:00.000Z"),
          isBroken: false,
          isCompleted: false,
          createdAt: new Date("2026-01-01T00:00:00.000Z"),
        } as any,
      ],
      now: new Date("2026-09-27T00:00:00.000Z"),
    });

    expect(JSON.stringify(ctx)).not.toMatch(/interest/i);
  });
});

describe("a new Vault is not given a rate it will never be paid", () => {
  it("writes zero rather than 7.00", () => {
    const storage = SRC("storage.ts");
    expect(storage).not.toContain('interestRate: "7.00"');
    expect(storage).toContain('interestRate: "0.00"');
  });
});

describe("the app screen and Fin agree", () => {
  it("the Vault screen still says there is no interest", () => {
    // If this copy is ever softened, the prompt above becomes the stricter of the two and the pair
    // should be revisited together rather than drifting apart.
    const vaultScreen = readFileSync(
      join(__dirname, "..", "..", "..", "..", "pulsepay-mobile", "app", "vault.tsx"),
      "utf8",
    );
    expect(vaultScreen).toMatch(/No interest, no returns/i);
  });
});
