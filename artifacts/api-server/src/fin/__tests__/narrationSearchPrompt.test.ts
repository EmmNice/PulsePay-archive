/**
 * Narration search reaches the model with its provenance and its limits attached.
 *
 * ## Three states, three different things to say
 *
 * This block has to distinguish outcomes that a single "no results" would flatten:
 *
 *   **absent**        — nobody searched. Fin answers from its ordinary context, and should
 *                       OFFER to search if the customer is hunting for a transaction.
 *   **searched, none** — the whole account really was looked through and nothing carries those
 *                       words. Sayable as a fact. Must NOT become "you never made that payment":
 *                       the customer may have written something other than what they remember.
 *   **matches**       — rows, possibly older than the period and possibly not settled.
 *
 * Getting the middle one wrong is the expensive mistake. A customer looking for a payment they
 * are worried about, told "there is no such transaction", concludes their money has vanished.
 *
 * ## And the rule that protects every total
 *
 * Search is the ONE place Fin sees unsettled rows — deliberately, because "what happened to the
 * payment I marked 'school fees'?" is usually asked because something went wrong with it. The
 * aggregates elsewhere are settled-only, and a refunded ₦20,000 bill counted as spending was
 * Fin's most serious factual error. So the block must say, in the block, that these rows are not
 * part of any total. That sentence is load-bearing, not decorative, and it is pinned here.
 */
import { describe, it, expect } from "vitest";

import { buildFinancialContext } from "../../ai/finContext.js";
import { buildFinSystemPrompt } from "../../ai/prompts/fin.js";

const NOW = new Date("2026-08-20T12:00:00Z");
const DAY = 86_400_000;

const LEDGER = [
  {
    amount: 2_000,
    type: "airtime",
    direction: "DEBIT",
    status: "completed",
    createdAt: new Date(NOW.getTime() - DAY),
    note: "Airtime top-up (MTN)",
    counterparty: null,
  },
];

function row(over: Partial<Record<string, unknown>> = {}) {
  return {
    amount: 18_000,
    type: "bank_transfer",
    direction: "DEBIT",
    status: "completed",
    createdAt: new Date("2026-06-11T09:30:00Z"),
    note: "Bank transfer — landlord balance",
    counterparty: "ADAEZE OKONKWO · GTBank",
    ...over,
  };
}

function contextWith(noteSearch?: { term: string; rows: any[]; truncated: boolean }) {
  return buildFinancialContext({
    balance: 250_000,
    periodLabel: "August to date",
    transactions: LEDGER,
    now: NOW,
    noteSearch,
  });
}

describe("nobody searched", () => {
  const ctx = contextWith(undefined);

  it("omits the key entirely", () => {
    expect(ctx.noteSearch).toBeUndefined();
  });

  it("renders no search block", () => {
    expect(buildFinSystemPrompt(ctx)).not.toContain("NARRATION SEARCH");
  });

  it("tells Fin to offer a search rather than leaving the customer with 'I cannot see it'", () => {
    /*
     * The whole point of the feature is reachability. A customer who asks about an old payment
     * in words the parser did not recognise must still be told the capability exists — phrased
     * as asking for the wording, never as describing how PulsePay works (see FIN_CONFIDENTIALITY).
     */
    const prompt = buildFinSystemPrompt(ctx);
    expect(prompt).toContain("search their whole history");
    expect(prompt).toContain("ask what the remark or description said");
  });
});

describe("searched, and nothing matched", () => {
  const ctx = contextWith({ term: "landlord balance", rows: [], truncated: false });

  it("is a present key with an empty list, not an absent one", () => {
    /*
     * The distinction the whole block turns on. `matches: []` means "looked, found nothing";
     * undefined means "did not look". Collapsing them loses the only useful answer.
     */
    expect(ctx.noteSearch).toBeDefined();
    expect(ctx.noteSearch!.matches).toEqual([]);
  });

  it("says the search happened and covered everything", () => {
    const prompt = buildFinSystemPrompt(ctx);
    expect(prompt).toContain("SEARCHED, NO MATCHES");
    expect(prompt).toContain("across all dates and all statuses");
  });

  it("forbids turning 'no match' into 'that payment does not exist'", () => {
    /*
     * The expensive mistake. Someone worried about a payment, told it does not exist, concludes
     * their money is gone — when all that happened is they remembered their own wording
     * differently.
     */
    const prompt = buildFinSystemPrompt(ctx);
    expect(prompt).toContain("Do NOT tell them the payment was never made or does not exist");
    expect(prompt).toContain("Offer to look again");
  });

  it("echoes the term so Fin can name what it looked for", () => {
    expect(buildFinSystemPrompt(ctx)).toContain("landlord balance");
  });
});

describe("matches found", () => {
  const ctx = contextWith({
    term: "landlord balance",
    rows: [row(), row({ status: "pending", createdAt: new Date("2026-07-02T10:00:00Z") })],
    truncated: false,
  });
  const prompt = buildFinSystemPrompt(ctx);

  it("lists them with amount, direction, date and narration", () => {
    expect(prompt).toContain("2 MATCHES");
    expect(prompt).toContain("₦18,000.00");
    expect(prompt).toContain("2026-06-11");
    expect(prompt).toContain("landlord balance");
  });

  it("says they may be older than the period, so Fin does not contradict itself", () => {
    /*
     * The prompt elsewhere says "you cannot see anything older than the records above". Without
     * this, Fin can quote a June row and in the same reply claim it cannot see June.
     */
    expect(prompt).toContain("may be older than the period");
    expect(prompt).toContain("ONE EXCEPTION, THIS TURN");
  });

  it("states that these rows are in NO total", () => {
    /*
     * Load-bearing. Every aggregate in the prompt is settled-only; these rows are not, and a
     * model that adds them to a category figure reintroduces exactly the refunded-bill error
     * the settled filter was added to fix.
     */
    expect(prompt).toContain("NOT PART OF ANY TOTAL");
    expect(prompt).toContain("Never add them to spending");
  });

  it("carries each real status and forbids interpreting it", () => {
    expect(prompt).toContain("status: pending");
    expect(prompt).toContain("status: completed");
    expect(prompt).toContain("A row marked pending is pending");
    expect(prompt).toContain("Never say a refund will be issued");
  });

  it("lowercases the status but never rewords it", () => {
    /*
     * "failed" must not become "unsuccessful" on the way to the model — the prompt requires Fin
     * to repeat the status, so the word it repeats has to be the word in the ledger.
     */
    const failed = contextWith({
      term: "school fees",
      rows: [row({ status: "FAILED" })],
      truncated: false,
    });
    expect(failed.noteSearch!.matches[0].status).toBe("failed");
  });

  it("says so when there are more matches than were listed", () => {
    const truncated = contextWith({ term: "rent", rows: [row()], truncated: true });
    const p = buildFinSystemPrompt(truncated);
    expect(p).toContain("There are MORE matches");
    expect(p).toContain("most recent ones");
  });
});

describe("search results go through the same gates as every other row", () => {
  it("truncates a long narration at 120 characters", () => {
    /*
     * `safeNote` is described in finContext.ts as a prompt-injection and cost control. Search
     * rows must not be a way around it — which is exactly why the route passes RAW rows and
     * lets buildFinancialContext shape them.
     */
    const long = "x".repeat(400);
    const ctx = contextWith({ term: "rent", rows: [row({ note: long })], truncated: false });
    const note = ctx.noteSearch!.matches[0].note;
    expect(note.length).toBeLessThanOrEqual(121);
    expect(note.endsWith("…")).toBe(true);
  });

  it("sanitises the counterparty", () => {
    // Anything with an @ is dropped entirely; digit runs of 4+ are stripped.
    const ctx = contextWith({
      term: "rent",
      rows: [row({ counterparty: "someone@example.com" })],
      truncated: false,
    });
    expect(ctx.noteSearch!.matches[0].counterparty).not.toContain("@");
  });

  it("reports direction from the row, not from the sign of the amount", () => {
    const credit = contextWith({
      term: "refund",
      rows: [row({ direction: "CREDIT", type: "transfer_in" })],
      truncated: false,
    });
    expect(credit.noteSearch!.matches[0].direction).toBe("in");
  });
});

describe("search does not depend on the planning lookups", () => {
  it("still renders when commitments were never looked up", () => {
    /*
     * `buildPlanning` returns {} without commitments, so a search assembled inside it would
     * vanish during exactly the kind of partial outage that makes people check their money.
     * This is why noteSearch is spread at the top level instead.
     */
    const ctx = contextWith({ term: "landlord balance", rows: [row()], truncated: false });
    expect(ctx.commitments).toBeUndefined();
    expect(ctx.noteSearch).toBeDefined();
    expect(buildFinSystemPrompt(ctx)).toContain("NARRATION SEARCH");
  });
});
