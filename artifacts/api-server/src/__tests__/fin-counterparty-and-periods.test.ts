import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { buildFinancialContext, sanitiseCounterparty } = await import("../ai/finContext");
const { namedPeriods } = await import("../ai/finPeriods");

const NOW = new Date("2026-08-28T12:00:00.000Z");

function tx(over: Record<string, unknown> = {}) {
  return {
    amount: "1000",
    type: "transfer",
    direction: "DEBIT",
    note: null,
    status: "completed",
    createdAt: new Date("2026-08-15T10:00:00.000Z"),
    ...over,
  } as any;
}

const ctx = (txs: any[]) =>
  buildFinancialContext({
    balance: "19000.00",
    currency: "NGN",
    periodLabel: "August to date",
    transactions: txs,
    now: NOW,
  });

describe("Fin can say who the money went to", () => {
  it("carries an external recipient name and bank through to the context", () => {
    const c = ctx([tx({ counterparty: "MICHAEL LINUS · OPay" })]);
    expect(c.recentTransactions[0]!.counterparty).toBe("MICHAEL LINUS · OPay");
  });

  it("carries an internal recipient name", () => {
    const c = ctx([tx({ counterparty: "Adaeze Okonkwo" })]);
    expect(c.recentTransactions[0]!.counterparty).toBe("Adaeze Okonkwo");
  });

  it("renders it in the prompt as 'to NAME' for a debit", async () => {
    const { buildFinSystemPrompt } = await import("../ai/prompts/fin");
    const rendered = buildFinSystemPrompt(ctx([tx({ counterparty: "MICHAEL LINUS" })]));
    expect(rendered).toContain("to MICHAEL LINUS");
  });

  it("renders it as 'from NAME' for a credit", async () => {
    const { buildFinSystemPrompt } = await import("../ai/prompts/fin");
    const rendered = buildFinSystemPrompt(
      ctx([tx({ direction: "CREDIT", type: "topup", counterparty: "FATAI GANIU" })]),
    );
    expect(rendered).toContain("from FATAI GANIU");
  });

  it("the rendered line carries no account-shaped digits", async () => {
    const { buildFinSystemPrompt } = await import("../ai/prompts/fin");
    const rendered = buildFinSystemPrompt(
      ctx([tx({ counterparty: "MICHAEL LINUS 1100090640" })]),
    );
    expect(rendered).toContain("MICHAEL LINUS");
    expect(rendered).not.toContain("1100090640");
  });

  it("omits the column entirely when there is no counterparty", () => {
    const c = ctx([tx({ type: "airtime", counterparty: null })]);
    expect(c.recentTransactions[0]!.counterparty).toBe("");
  });
});

describe("another customer's details cannot pass through, whatever is handed in", () => {
  it("strips an account number", () => {
    expect(sanitiseCounterparty("MICHAEL LINUS 1100090640")).toBe("MICHAEL LINUS");
  });

  it("strips a phone number", () => {
    expect(sanitiseCounterparty("ADA 09156136085")).toBe("ADA");
  });

  it("strips a BVN or NIN", () => {
    expect(sanitiseCounterparty("OLUMIDE 22316109912")).toBe("OLUMIDE");
  });

  it("drops anything containing an email outright", () => {
    expect(sanitiseCounterparty("Ada <ada@example.com>")).toBe("");
    expect(sanitiseCounterparty("ada@example.com")).toBe("");
  });

  it("returns nothing for a bare account number", () => {
    expect(sanitiseCounterparty("1100090640")).toBe("");
    expect(sanitiseCounterparty("9041572827 · OPay")).toBe("· OPay");
  });

  it("keeps short digit groups that are part of a legitimate name", () => {
    expect(sanitiseCounterparty("TRIPLE G 24 LTD")).toBe("TRIPLE G 24 LTD");
  });

  it("caps the length, so a long value cannot flood the prompt", () => {
    const out = sanitiseCounterparty("A".repeat(200));
    expect(out.length).toBeLessThanOrEqual(81);
    expect(out.endsWith("…")).toBe(true);
  });

  it("sanitises on the way INTO the context, not at the call site", () => {
    const c = ctx([tx({ counterparty: "MICHAEL LINUS 1100090640" })]);
    expect(c.recentTransactions[0]!.counterparty).toBe("MICHAEL LINUS");
    expect(JSON.stringify(c)).not.toContain("1100090640");
  });

  it("no account-shaped number survives anywhere in the context", () => {
    const c = ctx([
      tx({ counterparty: "A 1100090640", note: "sent to 9041572827" }),
      tx({ counterparty: "ada@example.com" }),
    ]);
    const serialised = JSON.stringify(c.recentTransactions.map((t) => t.counterparty));
    expect(serialised).not.toMatch(/\d{4,}/);
    expect(serialised).not.toContain("@");
  });
});

// These reads moved out of the money-chat handler into fin/dataAccess.ts, which is now the only
// module that turns an authenticated user into financial data. The assertions are unchanged in
// substance and are simply pointed at the new home — and they are stronger there, because the
// narrowing is now stated once rather than repeated per route.
describe("the counterparty read selects names, not rows", () => {
  const DATA_ACCESS = readFileSync(
    join(import.meta.dirname, "..", "fin", "dataAccess.ts"),
    "utf8",
  );

  function functionBlock(name: string): string {
    const at = DATA_ACCESS.indexOf(`export async function ${name}`);
    expect(at, `${name} should exist in fin/dataAccess.ts`).toBeGreaterThan(-1);
    const next = DATA_ACCESS.indexOf("\nexport async function ", at + 1);
    const block = DATA_ACCESS.slice(at, next === -1 ? undefined : next);
    return block.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  }

  const transferBlock = functionBlock("getTransferRecords");
  const namesBlock = functionBlock("getCounterpartyNames");

  it("reads only the recipient name and bank from bank_transfers", () => {
    expect(transferBlock).toContain("recipientAccountName");
    expect(transferBlock).toContain("recipientBankName");
  });

  it("does NOT read the counterparty's account number", () => {
    expect(transferBlock).not.toContain("recipientAccountNumber");
  });

  it("reads only first and last name for an internal counterparty", () => {
    expect(namesBlock).toContain("firstName");
    expect(namesBlock).toContain("lastName");
    expect(namesBlock).not.toMatch(/users\.email/);
    expect(namesBlock).not.toMatch(/users\.phone/);
    expect(namesBlock).not.toMatch(/users\.kycTier/);
    // The other side of a transfer is a name, never a balance.
    expect(namesBlock).not.toMatch(/wallets\.balance/);
  });

  it("scopes the bank_transfers read to the asking customer", () => {
    expect(transferBlock).toMatch(/eq\(bankTransfers\.userId, scope\.userId\)/);
  });

  it("excludes the asking customer's own wallet from the counterparty lookup", () => {
    expect(namesBlock).toMatch(/!==\s*scope\.walletId/);
  });
});

describe("rolling periods, because that is how customers ask", () => {
  it("provides a 30-day window", () => {
    const p = namedPeriods(NOW);
    expect(p.last30Days.label).toBe("the last 30 days");
    expect(p.last30Days.to).toEqual(NOW);
    const days = (NOW.getTime() - p.last30Days.from.getTime()) / 86_400_000;
    expect(days).toBeCloseTo(30, 5);
  });

  it("provides a 7-day window", () => {
    const p = namedPeriods(NOW);
    const days = (NOW.getTime() - p.last7Days.from.getTime()) / 86_400_000;
    expect(days).toBeCloseTo(7, 5);
  });

  it("totals the last 30 days, so the model reads a number instead of guessing", () => {
    const c = ctx([
      tx({ amount: "1000", createdAt: new Date("2026-08-15T10:00:00.000Z") }),
      tx({ amount: "500", createdAt: new Date("2026-08-05T10:00:00.000Z") }),
      tx({ amount: "9999", createdAt: new Date("2026-06-29T10:00:00.000Z") }),
    ]);
    const p = c.periods.find((x) => x.label === "the last 30 days");
    expect(p).toBeDefined();
    expect(p!.expenses).toBe(1500);
  });

  it("marks rolling windows complete, unlike a part-finished month", () => {
    const c = ctx([tx()]);
    const rolling = c.periods.find((x) => x.label === "the last 30 days");
    const thisMonth = c.periods.find((x) => x.label.startsWith("this month"));
    expect(rolling!.complete).toBe(true);
    expect(thisMonth!.complete).toBe(false);
  });

  it("keeps the calendar periods too — they answer different questions", () => {
    const labels = ctx([tx()]).periods.map((p) => p.label);
    expect(labels.some((l) => l.startsWith("this month"))).toBe(true);
    expect(labels.some((l) => l.startsWith("last month"))).toBe(true);
    expect(labels).toContain("the last 30 days");
  });
});
