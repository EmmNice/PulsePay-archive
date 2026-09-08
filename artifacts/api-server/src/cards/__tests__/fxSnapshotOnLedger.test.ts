/**
 * Every conversion PulsePay QUOTES records the rate it used — and nothing invents one it didn't.
 *
 * ## The question this answers
 *
 * HANDOVER.md reported that "funding rows record `fx_rate`, `fx_base_rate` and `fx_markup_rate` as
 * NULL while withdrawal rows record them", citing `card_transactions` 13 against 14, and concluded
 * "that is why the spread looks unapplied in the records".
 *
 * That is not true of the current code, and it matters that it be checked rather than assumed: the
 * funding insert in `routes/routes.ts` writes all four FX columns and has done since PR #118 on
 * 2026-08-15. So the NULLs on row 13 are one of two things, neither of which is a live defect in
 * the funding path:
 *
 *   1. a row written BEFORE #118, which no code change can retrofit — the rate it used was never
 *      recorded, and inventing one now would be fabricating a price; or
 *   2. a funding recorded by the Swerv webhook rather than by the funding route.
 *
 * The second case is the interesting one and it is CORRECT behaviour. `swervWebhook.ts` records a
 * `card.transaction` event with no FX columns because in that path there is no naira leg to
 * describe: the route that debits a wallet is the only thing that ever quotes a rate, and it
 * already writes the row and stores the issuer's transaction id so the webhook dedupes against it.
 * A webhook-recorded funding with no matching row is a movement PulsePay did not price. Writing
 * today's configured rate onto it would put a number in the ledger that no customer was ever
 * charged — worse than the NULL, because a NULL is visibly absent and a wrong rate is not.
 *
 * ## Why these assertions are structural
 *
 * The funding insert lives inside `registerRoutes`, a 26,000-line function behind a debit, a PIN
 * gate and an external issuer call. Reaching it in a unit test would mean reconstructing most of
 * the server. What can be checked cheaply, and is what actually regressed, is that each insert
 * SITE still carries the snapshot — and that the two directions carry the same set of columns as
 * each other, which is the comparison that catches one of them being extended and the other not.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dirname, "..", "..");
const read = (rel: string) => readFileSync(join(SRC, rel), "utf8");

/** The four columns that together describe a conversion: what rate, whose rate, and our margin. */
const FX_SNAPSHOT_FIELDS = ["fxRate", "fxBaseRate", "fxMarkupRate", "fxSpreadNgn"] as const;

/**
 * Pull the `.values({ … })` object of the insert CONTAINING a marker string.
 *
 * The marker is a distinctive line from inside the object — a description template — so the search
 * for `.values({` runs BACKWARDS from it. Searching forwards found the next unrelated insert in the
 * file instead, which made the assertions describe a `card_settings` write.
 *
 * Brace-matched rather than regex-captured, because these objects contain nested comments, braces
 * and template literals that a lazy `[\s\S]*?` would stop at the wrong one.
 */
function insertValuesContaining(src: string, marker: string): string {
  const from = src.indexOf(marker);
  if (from < 0) throw new Error(`marker not found: ${marker}`);
  const valuesAt = src.lastIndexOf(".values({", from);
  if (valuesAt < 0) throw new Error(`no .values({ before: ${marker}`);
  const open = src.indexOf("{", valuesAt);
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) return src.slice(open, i + 1);
    }
  }
  throw new Error(`unbalanced braces after: ${marker}`);
}

describe("a quoted conversion records its rate", () => {
  it("the funding insert records the full FX snapshot", () => {
    /*
     * Anchored on the funding row's own description text so it cannot silently start matching a
     * different `cardTransactions` insert if the file is reordered.
     */
    const values = insertValuesContaining(read("routes/routes.ts"), "`Fund from ₦${quote.amountNgn");
    for (const field of FX_SNAPSHOT_FIELDS) {
      expect(values, `funding row is missing ${field}`).toContain(`${field}:`);
    }
    expect(values).toContain("sourceAmountNgn:");
  });

  it("the withdrawal insert records the full FX snapshot", () => {
    const values = insertValuesContaining(read("cards/withdrawal.ts"), '"Withdraw to wallet"');
    for (const field of FX_SNAPSHOT_FIELDS) {
      expect(values, `withdrawal row is missing ${field}`).toContain(`${field}:`);
    }
    expect(values).toContain("sourceAmountNgn:");
  });

  it("both directions record the SAME set of columns as each other", () => {
    /*
     * The comparison, not two separate checks. The two inserts are the only places a conversion is
     * written down, and the failure worth catching is one of them being extended while the other is
     * forgotten — which is how the two rows came to look different in the first place.
     */
    const funding = insertValuesContaining(read("routes/routes.ts"), "`Fund from ₦${quote.amountNgn");
    const withdrawal = insertValuesContaining(read("cards/withdrawal.ts"), '"Withdraw to wallet"');
    const present = (values: string) => FX_SNAPSHOT_FIELDS.filter((f) => values.includes(`${f}:`));
    expect(present(funding)).toEqual(present(withdrawal));
  });

  it("the withdrawal row stores the OUTBOUND rate, so the ledger matches what was paid", () => {
    /*
     * `quote` here is a `UsdToNgnQuote`, whose `baseRate` / `markupRate` are the withdrawal pair
     * (see `quoteUsdToNgn`). Reading `fxConfig.baseRate` directly at this insert instead would
     * record the funding rate on a row the customer was paid at the withdrawal rate — and it is the
     * row `cards/reversal.ts` later reads to decide what to give back.
     */
    const values = insertValuesContaining(read("cards/withdrawal.ts"), '"Withdraw to wallet"');
    expect(values).toContain("fxBaseRate: quote.baseRate");
    expect(values).toContain("fxMarkupRate: quote.markupRate");
    expect(values).not.toContain("fxConfig.baseRate");
  });
});

describe("nothing invents a rate it never quoted", () => {
  it("the Swerv webhook's card-transaction insert claims no FX rate", () => {
    /*
     * Deliberate, and the reason the NULLs in HANDOVER.md are not a bug to fix in this path. The
     * webhook describes a movement at the issuer; it has no naira leg, because the only thing that
     * converts naira is the funding route, which writes its own row first and stores the issuer's
     * transaction id for the webhook to dedupe against.
     *
     * If somebody ever "fixes" the NULLs by stamping the current configured rate here, this fails —
     * which is the point. A NULL is visibly absent; a plausible wrong rate is not, and it would be
     * read as evidence of what a customer was charged.
     */
    const values = insertValuesContaining(
      read("webhooks/swervWebhook.ts"),
      'descriptionParts.join(" ") || "Card transaction"',
    );
    // Guard the marker: an empty match would make the assertions below pass vacuously.
    expect(values).toContain("merchantMid:");
    for (const field of FX_SNAPSHOT_FIELDS) {
      expect(values, `webhook row must not fabricate ${field}`).not.toContain(`${field}:`);
    }
  });

  it("a reversal prefers the rate on the original row over any current rate", () => {
    /*
     * The whole purpose of the snapshot columns. Reversing at today's rate would hand back a
     * different amount of naira than the customer paid — a small unintended FX trade in whichever
     * direction the rate had moved.
     */
    const src = read("cards/reversal.ts");
    expect(src).toMatch(/historicalRate = tx\.fxBaseRate/);
    expect(src).toMatch(/reversalRate = historicalRate \?\?/);
  });
});
