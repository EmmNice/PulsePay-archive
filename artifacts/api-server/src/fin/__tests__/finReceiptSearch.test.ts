// "Can you find the receipt where I wrote food?"
//
// A customer sends money and types a note on it. Weeks later the note is the only thing they still
// remember — not the amount, not the date, and often not the person's name, because they were paying
// an account number somebody sent them on WhatsApp. So the question is "find the one I described as
// food", and the answer they want is: who got it, at which bank, and when.
//
// Before this, Fin could find the row and could not answer any of the three. The name only appeared
// because a regex scraped it back out of the sentence PulsePay composed for the ledger note, the bank
// was nowhere in that sentence at all, and the date was a bare `YYYY-MM-DD` with no time of day.
//
// These tests pin all three, plus the two things that make the answer wrong in a worse way: naming a
// bank that was never recorded, and listing the same payment twice because it matched in two columns.

import { describe, it, expect, vi, beforeEach } from "vitest";

import {
  searchTermInQuestion,
  searchTermCandidates,
  transfersMissingFromLedger,
  MAX_SEARCH_TERM_CANDIDATES,
} from "../transactionSearch.js";
import { buildFinancialContext, sanitiseBank } from "../../ai/finContext.js";
import { buildFinSystemPrompt } from "../../ai/prompts/fin.js";
import { lagosTimeOfDay } from "../../ai/finPeriods.js";

const NOW = new Date("2026-09-27T12:00:00Z");

// 09:30 UTC is 10:30 in Lagos. Chosen so a wrong answer is visibly wrong rather than coincidentally
// right, which a UTC-equals-local time would hide.
const SENT_AT = new Date("2026-09-11T09:30:00Z");

function transferRow(over: Record<string, unknown> = {}) {
  return {
    amount: 18_000,
    type: "bank_transfer",
    direction: "DEBIT",
    status: "completed",
    createdAt: SENT_AT,
    note: "Bank transfer to ADAEZE OKONKWO (0123456789) — food stuff",
    counterparty: "ADAEZE OKONKWO · GTBank",
    counterpartyName: "ADAEZE OKONKWO",
    counterpartyBank: "GTBank",
    ...over,
  };
}

function contextWith(rows: any[], term = "food") {
  return buildFinancialContext({
    balance: 250_000,
    periodLabel: "September to date",
    transactions: [],
    now: NOW,
    noteSearch: { term, rows, truncated: false },
  });
}

describe("the words a customer uses for the note they typed", () => {
  // The phrasing that failed: "with the description" put the connector INTO the search term, so the
  // query looked for "%with the description food%" and matched nothing.
  it.each([
    ["find any receipt with the description food", "food"],
    ["find any receipt with the description or note with food", "food"],
    ["can you find the transfer with a note of food stuff", "food stuff"],
    ["search for the payment with description food stuff", "food stuff"],
    ["look for the transaction whose remark says food stuff", "food stuff"],
    ["which transfer was for food stuff", "food stuff"],
    ["find the receipt labelled food stuff", "food stuff"],
    ["i wrote food stuff on it", "food stuff"],
    ["show me the payment with the word food", "food"],
    ["find the receipt with the memo school fees", "school fees"],
    ["locate the transfer described as rent for August", "rent for August"],
  ])("%s -> %s", (question, expected) => {
    expect(searchTermInQuestion(question)).toBe(expected);
  });

  it("recognises 'receipt' as the thing being searched, not the thing to search for", () => {
    // "receipt" is a stopword AND a record noun. Without the second, the term became
    // "receipt with food in it" and nothing matched.
    const term = searchTermInQuestion("find any receipt with food in it");
    expect(term).toBe("food");
  });

  it("drops trailing chatter that is not part of the note", () => {
    expect(searchTermInQuestion("find the transfer with description food stuff please")).toBe(
      "food stuff",
    );
    expect(searchTermInQuestion("search for the payment with note transport abeg")).toBe(
      "transport",
    );
  });

  it("still refuses a question that names no text to look for", () => {
    expect(searchTermInQuestion("what did I spend this month")).toBeNull();
    expect(searchTermInQuestion("show me my transactions")).toBeNull();
    expect(searchTermInQuestion("")).toBeNull();
  });

  it("never turns a bare amount into a search term", () => {
    expect(searchTermInQuestion("find the transaction for 5000")).toBeNull();
  });
});

describe("a second, narrower term for when the first one was too greedy", () => {
  it("offers the leading words when the sentence ran on past the note", () => {
    // The capture is greedy to the first clause-ending punctuation, so a chatty question drags the
    // rest of the sentence in. Widest first, then the part that is actually the note.
    const candidates = searchTermCandidates("find the receipt with description food for my sister");
    expect(candidates[0]).toBe("food for my sister");
    expect(candidates[1]).toBe("food");
  });

  it("offers only one term when the whole term is already content", () => {
    expect(searchTermCandidates("find the transfer with note school fees")).toEqual([
      "school fees",
    ]);
  });

  it("offers nothing when there was no term at all", () => {
    expect(searchTermCandidates("how much did I spend")).toEqual([]);
  });

  it("is bounded, so one question cannot become a sequence of queries", () => {
    const candidates = searchTermCandidates(
      "find the receipt with the description food for my sister and her children",
    );
    expect(candidates.length).toBeLessThanOrEqual(MAX_SEARCH_TERM_CANDIDATES);
  });
});

describe("a payment that matched in both columns is one payment", () => {
  it("keeps the ledger row and drops the duplicate transfer", () => {
    const ledger = [{ gatewayTransactionReference: "PP-XFER-42" }];
    const transfers = [{ id: 42 }, { id: 43 }];
    expect(transfersMissingFromLedger(ledger, transfers)).toEqual([{ id: 43 }]);
  });

  it("keeps a transfer whose narration matched but whose ledger note did not", () => {
    // `storage.createBankTransfer` writes the transfer row without composing a ledger note, so
    // these exist. Dropping them would lose the receipt the customer is asking for.
    expect(transfersMissingFromLedger([], [{ id: 7 }])).toEqual([{ id: 7 }]);
  });

  it("ignores ledger rows that are not transfers", () => {
    const ledger = [
      { gatewayTransactionReference: null },
      { gatewayTransactionReference: "FLW-REF-99" },
    ];
    expect(transfersMissingFromLedger(ledger, [{ id: 1 }])).toEqual([{ id: 1 }]);
  });
});

describe("who, which bank, and when", () => {
  const ctx = contextWith([transferRow()]);
  const match = ctx.noteSearch!.matches[0]!;

  it("carries the recipient's name without the bank glued to it", () => {
    expect(match.counterparty).toBe("ADAEZE OKONKWO");
  });

  it("carries the bank as its own field", () => {
    expect(match.bank).toBe("GTBank");
  });

  it("carries the time of day in Lagos time, not UTC", () => {
    expect(match.timeOfDay).toBe("10:30 (WAT)");
    expect(match.date).toBe("2026-09-11");
  });

  it("renders all three on the line the model reads", () => {
    const prompt = buildFinSystemPrompt(ctx);
    expect(prompt).toContain("2026-09-11 at 10:30 (WAT)");
    expect(prompt).toContain("to ADAEZE OKONKWO");
    expect(prompt).toContain("bank: GTBank");
  });

  it("tells the model to lead with them instead of pointing at another screen", () => {
    const prompt = buildFinSystemPrompt(ctx);
    expect(prompt).toContain("LEAD with those");
    expect(prompt).toContain("Do not send them to another screen");
  });

  it("says the name is the one the receiving bank returned, not a nickname", () => {
    expect(buildFinSystemPrompt(ctx)).toContain("account name the receiving bank returned");
  });

  it("does not present the recorded time as the moment the money landed", () => {
    const prompt = buildFinSystemPrompt(ctx);
    expect(prompt).toContain("when PulsePay recorded the transaction");
    expect(prompt).toContain("not the moment the receiving bank credited");
  });
});

describe("a bank that was never recorded is not invented", () => {
  const internal = contextWith([
    transferRow({
      note: "Transfer to Adaeze Okonkwo",
      counterparty: "Adaeze Okonkwo",
      counterpartyName: "Adaeze Okonkwo",
      counterpartyBank: null,
    }),
  ]);

  it("leaves the bank empty rather than guessing PulsePay", () => {
    expect(internal.noteSearch!.matches[0]!.bank).toBe("");
  });

  it("renders no bank field at all", () => {
    expect(buildFinSystemPrompt(internal)).not.toContain("bank:");
  });

  it("instructs the model to say so plainly instead of naming one", () => {
    const prompt = buildFinSystemPrompt(internal);
    expect(prompt).toContain("No bank is shown");
    expect(prompt).toContain("do NOT name one");
  });

  it("says nothing about a missing bank when every row has one", () => {
    expect(buildFinSystemPrompt(contextWith([transferRow()]))).not.toContain("No bank is shown");
  });

  it("leaves the bank empty for a bill, which has no counterparty bank", () => {
    const bill = contextWith([
      transferRow({
        type: "electricity",
        note: "Electricity Bill (IKEDC) for food money meter",
        counterparty: null,
        counterpartyName: null,
        counterpartyBank: null,
      }),
    ]);
    expect(bill.noteSearch!.matches[0]!.bank).toBe("");
  });
});

describe("the bank name is narrowed like every other value that reaches the model", () => {
  it("keeps an ordinary bank name unchanged", () => {
    expect(sanitiseBank("Guaranty Trust Bank")).toBe("Guaranty Trust Bank");
    expect(sanitiseBank("9 Payment Service Bank")).toBe("9 Payment Service Bank");
  });

  it("drops an account-shaped number that found its way into the column", () => {
    expect(sanitiseBank("OPay 1100090640")).toBe("OPay");
  });

  it("drops anything email-shaped outright", () => {
    expect(sanitiseBank("ops@bank.example")).toBe("");
  });

  it("returns empty for nothing, rather than a placeholder", () => {
    expect(sanitiseBank(null)).toBe("");
    expect(sanitiseBank(undefined)).toBe("");
    expect(sanitiseBank("   ")).toBe("");
  });

  it("caps the length so a long value cannot flood the prompt", () => {
    const out = sanitiseBank("B".repeat(200));
    expect(out.length).toBeLessThanOrEqual(61);
  });
});

describe("a row with no usable timestamp says nothing about the time", () => {
  it("omits the time rather than printing a wrong one", () => {
    const ctx = contextWith([transferRow({ createdAt: null })]);
    expect(ctx.noteSearch!.matches[0]!.timeOfDay).toBe("");
    expect(buildFinSystemPrompt(ctx)).not.toContain("at  ·");
  });

  it("omits it for an unparseable date too", () => {
    const ctx = contextWith([transferRow({ createdAt: "not a date" })]);
    expect(ctx.noteSearch!.matches[0]!.timeOfDay).toBe("");
  });
});

describe("Lagos time of day", () => {
  it("adds the one-hour offset Nigeria keeps all year", () => {
    expect(lagosTimeOfDay(new Date("2026-09-11T09:30:00Z"))).toBe("10:30 (WAT)");
    expect(lagosTimeOfDay(new Date("2026-01-11T09:30:00Z"))).toBe("10:30 (WAT)");
  });

  it("names the zone, so a customer knows it is their own clock", () => {
    expect(lagosTimeOfDay(NOW)).toContain("(WAT)");
  });

  it("rolls past midnight correctly", () => {
    // 23:30 UTC is 00:30 the next day in Lagos — the case a UTC-only date gets wrong.
    expect(lagosTimeOfDay(new Date("2026-09-11T23:30:00Z"))).toBe("00:30 (WAT)");
  });
});

// The join that produces the name and the bank. Mocked at the accessor boundary: what is under test
// is the mapping from ledger rows to counterparties, not the SQL — that is covered against a real
// database in finDataAccessIsolation.integration.test.ts.
describe("the counterparty join, applied to whichever list asks for it", () => {
  const getTransferRecords = vi.fn();
  const getCounterpartyNames = vi.fn();

  vi.doMock("../dataAccess.js", () => ({ getTransferRecords, getCounterpartyNames }));

  let enrichCounterparties: typeof import("../counterparties.js")["enrichCounterparties"];
  const scope = { userId: "u-1", walletId: 11, __finScope: true } as const;

  beforeEach(async () => {
    getTransferRecords.mockReset();
    getCounterpartyNames.mockReset();
    getTransferRecords.mockResolvedValue([]);
    getCounterpartyNames.mockResolvedValue([]);
    ({ enrichCounterparties } = await import("../counterparties.js"));
  });

  it("splits an external transfer into a name, a bank, and a combined label", async () => {
    getTransferRecords.mockResolvedValue([
      { id: 42, name: "ADAEZE OKONKWO", bank: "GTBank" },
    ]);

    const [row] = await enrichCounterparties(scope, [
      { gatewayTransactionReference: "PP-XFER-42", fromWalletId: 11, toWalletId: null },
    ]);

    expect(row!.counterpartyName).toBe("ADAEZE OKONKWO");
    expect(row!.counterpartyBank).toBe("GTBank");
    expect(row!.counterparty).toBe("ADAEZE OKONKWO · GTBank");
  });

  it("gives an internal transfer a name and no bank", async () => {
    getCounterpartyNames.mockResolvedValue([
      { walletId: 99, firstName: "Adaeze", lastName: "Okonkwo" },
    ]);

    const [row] = await enrichCounterparties(scope, [
      { gatewayTransactionReference: null, fromWalletId: 11, toWalletId: 99 },
    ]);

    expect(row!.counterpartyName).toBe("Adaeze Okonkwo");
    // There is no second bank in a wallet-to-wallet transfer. Saying "PulsePay" would be a fact we
    // made up, and Fin would repeat it as though we had looked it up.
    expect(row!.counterpartyBank).toBeNull();
  });

  it("leaves a bill or a top-up with no counterparty at all", async () => {
    const [row] = await enrichCounterparties(scope, [
      { gatewayTransactionReference: "FLW-1234", fromWalletId: 11, toWalletId: null },
    ]);

    expect(row!.counterparty).toBeNull();
    expect(row!.counterpartyName).toBeNull();
    expect(row!.counterpartyBank).toBeNull();
  });

  it("resolves the counterparty from whichever leg is not the caller's wallet", async () => {
    getCounterpartyNames.mockResolvedValue([
      { walletId: 77, firstName: "Fatai", lastName: "Ganiu" },
    ]);

    const [credit] = await enrichCounterparties(scope, [
      { gatewayTransactionReference: null, fromWalletId: 77, toWalletId: 11 },
    ]);

    expect(credit!.counterpartyName).toBe("Fatai Ganiu");
  });

  it("makes one round trip per source however many rows are passed in", async () => {
    getTransferRecords.mockResolvedValue([{ id: 1, name: "A", bank: "B" }]);

    await enrichCounterparties(
      scope,
      Array.from({ length: 40 }, (_, i) => ({
        gatewayTransactionReference: `PP-XFER-${i}`,
        fromWalletId: 11,
        toWalletId: null,
      })),
    );

    expect(getTransferRecords).toHaveBeenCalledTimes(1);
    expect(getCounterpartyNames).toHaveBeenCalledTimes(1);
  });

  it("reads nothing at all for an empty list", async () => {
    expect(await enrichCounterparties(scope, [])).toEqual([]);
    expect(getTransferRecords).not.toHaveBeenCalled();
    expect(getCounterpartyNames).not.toHaveBeenCalled();
  });
});
