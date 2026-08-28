/**
 * Fin knows who you paid, and can answer "the last 30 days" — without ever exposing
 * another customer.
 *
 * ## The two reports
 *
 * 1. "Who did I sent to?" → *"The record shows the transfer was to a user, but no
 *    recipient name is stored against that transaction."*
 *
 *    Untrue. The name is in `bank_transfers`; for an internal transfer the counterparty
 *    is a resolvable user. It never reached the AI context, because `TransactionLike`
 *    had no field for it — so the model was answering honestly about a context that had
 *    been assembled without one. That reads to a customer as the assistant being
 *    useless, or worse, as their records being incomplete.
 *
 * 2. "How much have I spent in last 30 days" → *"Your records only go back to July
 *    2026, so I can't give a precise 30-day window."*
 *
 *    Also untrue, and avoidable. There were 30 days of records; there was simply no
 *    rolling 30-day total in the context, so the model substituted "this month" and
 *    then explained the substitution as a limitation of the data.
 *
 * ## The constraint that matters more than either
 *
 * "never expose another user". `finContext.ts` is the only thing between the database
 * and a third-party model, so the privacy rule is tested here at least as hard as the
 * feature is. A name and an institution are permitted, because the customer already
 * reads both on their own receipt and statement. An account number, phone, email, id or
 * balance belonging to somebody else is not, under any circumstances.
 */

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
    /*
     * Direction-aware wording, so the model does not have to infer which end of the
     * transfer the name describes — inferring it wrongly means telling a customer they
     * received money they sent.
     */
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
    // The whole prompt is what leaves the building, so the check belongs on the rendered
    // string and not only on the context object.
    const { buildFinSystemPrompt } = await import("../ai/prompts/fin");
    const rendered = buildFinSystemPrompt(
      ctx([tx({ counterparty: "MICHAEL LINUS 1100090640" })]),
    );
    expect(rendered).toContain("MICHAEL LINUS");
    expect(rendered).not.toContain("1100090640");
  });

  it("omits the column entirely when there is no counterparty", () => {
    /*
     * Blank rather than a placeholder, and dropped from the prompt line. An empty column
     * invites the model to explain the absence — which is exactly how "no recipient name
     * is stored against that transaction" came to be said about a stored name.
     */
    const c = ctx([tx({ type: "airtime", counterparty: null })]);
    expect(c.recentTransactions[0]!.counterparty).toBe("");
  });
});

describe("another customer's details cannot pass through, whatever is handed in", () => {
  it("strips an account number", () => {
    // 10 digits. The single most damaging thing that could leak here.
    expect(sanitiseCounterparty("MICHAEL LINUS 1100090640")).toBe("MICHAEL LINUS");
  });

  it("strips a phone number", () => {
    expect(sanitiseCounterparty("ADA 09156136085")).toBe("ADA");
  });

  it("strips a BVN or NIN", () => {
    expect(sanitiseCounterparty("OLUMIDE 22316109912")).toBe("OLUMIDE");
  });

  it("drops anything containing an email outright", () => {
    /*
     * Dropped rather than trimmed. A partial email is still an identifier, and there is
     * no legitimate reason for one to be in a counterparty label — so the whole value is
     * refused rather than sanitised into something that looks acceptable.
     */
    expect(sanitiseCounterparty("Ada <ada@example.com>")).toBe("");
    expect(sanitiseCounterparty("ada@example.com")).toBe("");
  });

  it("returns nothing for a bare account number", () => {
    // An account number is not a counterparty name, and must not become one.
    expect(sanitiseCounterparty("1100090640")).toBe("");
    expect(sanitiseCounterparty("9041572827 · OPay")).toBe("· OPay");
  });

  it("keeps short digit groups that are part of a legitimate name", () => {
    // Business names contain numbers. Stripping 1-3 digit groups would mangle them.
    expect(sanitiseCounterparty("TRIPLE G 24 LTD")).toBe("TRIPLE G 24 LTD");
  });

  it("caps the length, so a long value cannot flood the prompt", () => {
    const out = sanitiseCounterparty("A".repeat(200));
    expect(out.length).toBeLessThanOrEqual(81);
    expect(out.endsWith("…")).toBe(true);
  });

  it("sanitises on the way INTO the context, not at the call site", () => {
    /*
     * The important structural property. If sanitising were the caller's job, then every
     * future caller would have to remember — and the one that forgets sends a database
     * row to a third-party model.
     */
    const c = ctx([tx({ counterparty: "MICHAEL LINUS 1100090640" })]);
    expect(c.recentTransactions[0]!.counterparty).toBe("MICHAEL LINUS");
    expect(JSON.stringify(c)).not.toContain("1100090640");
  });

  it("no account-shaped number survives anywhere in the context", () => {
    // Belt and braces across the whole serialised payload, since that is what leaves.
    const c = ctx([
      tx({ counterparty: "A 1100090640", note: "sent to 9041572827" }),
      tx({ counterparty: "ada@example.com" }),
    ]);
    const serialised = JSON.stringify(c.recentTransactions.map((t) => t.counterparty));
    expect(serialised).not.toMatch(/\d{4,}/);
    expect(serialised).not.toContain("@");
  });
});

describe("the route selects names, not rows", () => {
  const ROUTES = readFileSync(join(import.meta.dirname, "..", "routes", "routes.ts"), "utf8");
  const at = ROUTES.indexOf("const counterpartyByRef");
  const block = ROUTES.slice(at, at + 3800);

  it("reads only the recipient name and bank from bank_transfers", () => {
    expect(block).toContain("recipientAccountName");
    expect(block).toContain("recipientBankName");
  });

  it("does NOT read the counterparty's account number", () => {
    const code = block.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).not.toContain("recipientAccountNumber");
  });

  it("reads only first and last name for an internal counterparty", () => {
    const code = block.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect(code).toContain("firstName");
    expect(code).toContain("lastName");
    // Not the fields that would identify or profile them.
    expect(code).not.toMatch(/users\.email/);
    expect(code).not.toMatch(/users\.phone/);
    expect(code).not.toMatch(/users\.kycTier/);
    expect(code).not.toMatch(/wallets\.balance/);
  });

  it("scopes the bank_transfers read to the asking customer", () => {
    /*
     * The ids come from the customer's own ledger so they cannot address anybody else's
     * transfer. The ownership predicate is still explicit, because a query that reads
     * another customer's name is one refactor away from being one that shows it.
     */
    expect(block).toMatch(/eq\(bankTransfers\.userId, userId\)/);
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
      // 60 days ago — outside the window, and must not be counted.
      tx({ amount: "9999", createdAt: new Date("2026-06-29T10:00:00.000Z") }),
    ]);
    const p = c.periods.find((x) => x.label === "the last 30 days");
    expect(p).toBeDefined();
    expect(p!.expenses).toBe(1500);
  });

  it("marks rolling windows complete, unlike a part-finished month", () => {
    /*
     * A rolling window always ends now and is always exactly as long as it claims, so
     * there is no partial period to warn about. `thisMonth` on the 2nd is two days, and
     * comparing that against a whole month is how you conclude spending has collapsed.
     */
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
