/**
 * Every conversion PulsePay QUOTES records the rate it used — and nothing invents one it didn't.
 *
 * ## The question this answers
 *
 * Funding can first be observed by the webhook and later matched by the synchronous route. The
 * webhook must not invent a naira/FX leg it never quoted, while the matching route must fill only
 * still-null route-owned snapshot columns on that same row. This keeps the evidence complete
 * without making enrichment permission to apply the card balance twice.
 *
 * Rows predating the FX snapshot remain NULL because no code can reconstruct the actual quote
 * honestly. Likewise, an unmatched webhook-only funding remains NULL: no PulsePay route priced it.
 * A webhook-first row that is subsequently matched by issuer transaction id is different—the route
 * owns the real quote and null-only enrichment records it.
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
 * Pull the object containing a marker from either a direct `.values({ … })` insert or the funding
 * observation helper call. The funding route moved insertion behind that helper so identity,
 * settlement claiming and null-only audit enrichment share one transaction.
 *
 * Brace-matched rather than regex-captured, because these objects contain nested comments, braces
 * and template literals that a lazy expression would stop at incorrectly.
 */
function insertValuesContaining(src: string, marker: string): string {
  const from = src.indexOf(marker);
  if (from < 0) throw new Error(`marker not found: ${marker}`);
  const directInsert = src.lastIndexOf(".values({", from);
  const fundingObservation = src.lastIndexOf(
    "observeFundingTransaction(tx, fundingIdentity, {",
    from,
  );
  const webhookValues = src.lastIndexOf("const transactionValues = {", from);
  const valuesAt = Math.max(directInsert, fundingObservation, webhookValues);
  if (valuesAt < 0) throw new Error(`no transaction values object before: ${marker}`);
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

    const identityHelper = read("cards/fundingTransactionIdentity.ts");
    for (const field of ["sourceAmountNgn", ...FX_SNAPSHOT_FIELDS]) {
      expect(identityHelper, `${field} must enrich only a NULL webhook-first field`).toContain(
        `COALESCE(\${cardTransactions.${field}}, \${values.${field}})`,
      );
    }
    expect(identityHelper).toContain("fundingBalanceAppliedAt");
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
