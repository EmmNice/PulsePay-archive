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
    const note = penaltyNote("Rent Fund");
    expect(note).toContain("Rent Fund");
    expect(note).toContain("2.5%");
  });
});

describe("the web UI cannot silently diverge from the charged rate", () => {
  it("quotes the confirmation figure from the server, not from a local rate", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(
      path.join(__dirname, "..", "..", "..", "..", "pulsepay-web", "src", "pages", "Vault.tsx"),
      "utf8",
    );

    expect(src).not.toMatch(/PENALTY_RATE\s*=/);
    expect(src).not.toMatch(/saved\s*\*\s*0?\.\d+/);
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
    const fs = await import("fs");
    const path = await import("path");
    const src = fs.readFileSync(
      path.join(__dirname, "..", "..", "ai", "prompts", "general.ts"),
      "utf8",
    );

    expect(src).toContain("VAULT_EARLY_BREAK_PENALTY_LABEL");
    const hardcoded = src.match(/\d+(\.\d+)?%\s*early-withdrawal fee/g);
    expect(hardcoded).toBeNull();
  });

  it("actually renders the rate into the prompt text", async () => {
    const { buildGeneralSystemPrompt } = await import("../../ai/prompts/general");
    const prompt = buildGeneralSystemPrompt({});
    expect(prompt).toContain("2.5% early-withdrawal fee");
    expect(prompt).not.toContain("VAULT_EARLY_BREAK_PENALTY_LABEL");
    expect(prompt).not.toContain("${");
  });
});
