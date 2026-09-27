// What Fin is actually told about a Vault the customer closed.
//
// The filtering is tested in finClosedVaults.test.ts. This is the other half: that the rendered prompt
// says nothing about a closed Vault on an ordinary turn, and that when one IS shown it is framed as
// finished rather than folded back into the customer's savings.

import { describe, it, expect } from "vitest";

import { buildFinancialContext } from "../../ai/finContext.js";
import { buildFinSystemPrompt } from "../../ai/prompts/fin.js";
import { buildVaultsContext } from "../vaultContext.js";

const NOW = new Date("2026-09-27T09:00:00.000Z");
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY);

function vaultRow(over: Record<string, unknown> = {}) {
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
    createdAt: new Date("2026-01-01T00:00:00.000Z"),
    closedAt: null,
    ...over,
  } as any;
}

const HOLIDAY_CLOSED = vaultRow({
  id: 2,
  name: "Holiday",
  savedAmount: "0.00",
  targetAmount: "300000.00",
  isBroken: true,
  closedAt: daysAgo(60),
});

function promptFor(vaultRows: any[], includeClosed: boolean) {
  const vaults = buildVaultsContext({ vaults: vaultRows, now: NOW, includeClosed });
  return buildFinSystemPrompt(
    buildFinancialContext({
      balance: 50_000,
      periodLabel: "September to date",
      transactions: [],
      now: NOW,
      vaults,
    }),
  );
}

describe("an ordinary turn says nothing about a closed Vault", () => {
  const prompt = promptFor([vaultRow(), HOLIDAY_CLOSED], false);

  it("does not name it", () => {
    expect(prompt).not.toContain("Holiday");
  });

  it("renders no closed-Vault section", () => {
    expect(prompt).not.toContain("VAULTS THEY CLOSED EARLIER");
  });

  it("still describes the Vault they actually have", () => {
    expect(prompt).toContain("Rent");
    expect(prompt).toContain("## PULSE VAULT — current configuration");
  });

  it("does not count it in the total", () => {
    expect(prompt).toContain("Total across all Vaults: ₦120,000.00");
  });
});

describe("when they ask, it appears and is framed as finished", () => {
  const prompt = promptFor([vaultRow(), HOLIDAY_CLOSED], true);

  it("names it, with when it was withdrawn", () => {
    expect(prompt).toContain("VAULTS THEY CLOSED EARLIER");
    expect(prompt).toContain("Holiday");
    expect(prompt).toContain("withdrawn 2026-07-29");
    expect(prompt).toContain("60 days ago");
  });

  it("says it holds nothing and is in no total", () => {
    expect(prompt).toContain("It holds nothing now");
    expect(prompt).toMatch(/not part of anything above/i);
  });

  it("tells Fin not to carry it into later answers", () => {
    expect(prompt).toMatch(/Do not carry them into later answers/i);
  });

  it("forbids guessing what happened to the money", () => {
    expect(prompt).toMatch(/cannot see where the money went/i);
    expect(prompt).toMatch(/do not offer to reopen or restore one/i);
  });

  it("keeps the live Vault total unchanged", () => {
    expect(prompt).toContain("Total across all Vaults: ₦120,000.00");
  });
});

describe("a customer whose only Vault is closed", () => {
  it("is told they have none OPEN, not that they never had one", () => {
    // A flat "you have no Vault" would be answering from a filtered list as though it were the whole
    // record.
    const prompt = promptFor([HOLIDAY_CLOSED], false);
    expect(prompt).toContain("no Vault OPEN");
    expect(prompt).toMatch(/not "you have never had one"/i);
    expect(prompt).not.toContain("Holiday");
  });

  it("still gets the closed one when they ask about it", () => {
    const prompt = promptFor([HOLIDAY_CLOSED], true);
    expect(prompt).toContain("no Vault OPEN");
    expect(prompt).toContain("Holiday");
    expect(prompt).toContain("VAULTS THEY CLOSED EARLIER");
  });
});

describe("a recently withdrawn Vault is not treated as history", () => {
  it("stays in the live list, where its state is already explained", () => {
    const recent = vaultRow({
      id: 3,
      name: "Car",
      savedAmount: "0.00",
      isBroken: true,
      closedAt: daysAgo(2),
    });
    const prompt = promptFor([recent], false);
    expect(prompt).toContain("Car");
    expect(prompt).toContain("BROKEN — withdrawn early");
    expect(prompt).not.toContain("VAULTS THEY CLOSED EARLIER");
  });
});
