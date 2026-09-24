import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dirname, "..", "..");
const read = (rel: string) => readFileSync(join(SRC, rel), "utf8");

const FX_SNAPSHOT_FIELDS = ["fxRate", "fxBaseRate", "fxMarkupRate", "fxSpreadNgn"] as const;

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
    const funding = insertValuesContaining(read("routes/routes.ts"), "`Fund from ₦${quote.amountNgn");
    const withdrawal = insertValuesContaining(read("cards/withdrawal.ts"), '"Withdraw to wallet"');
    const present = (values: string) => FX_SNAPSHOT_FIELDS.filter((f) => values.includes(`${f}:`));
    expect(present(funding)).toEqual(present(withdrawal));
  });

  it("the withdrawal row stores the OUTBOUND rate, so the ledger matches what was paid", () => {
    const values = insertValuesContaining(read("cards/withdrawal.ts"), '"Withdraw to wallet"');
    expect(values).toContain("fxBaseRate: quote.baseRate");
    expect(values).toContain("fxMarkupRate: quote.markupRate");
    expect(values).not.toContain("fxConfig.baseRate");
  });
});

describe("nothing invents a rate it never quoted", () => {
  it("the Swerv webhook's card-transaction insert claims no FX rate", () => {
    const values = insertValuesContaining(
      read("webhooks/swervWebhook.ts"),
      'descriptionParts.join(" ") || "Card transaction"',
    );
    expect(values).toContain("merchantMid:");
    for (const field of FX_SNAPSHOT_FIELDS) {
      expect(values, `webhook row must not fabricate ${field}`).not.toContain(`${field}:`);
    }
  });

  it("a reversal prefers the rate on the original row over any current rate", () => {
    const src = read("cards/reversal.ts");
    expect(src).toMatch(/historicalRate = tx\.fxBaseRate/);
    expect(src).toMatch(/reversalRate = historicalRate \?\?/);
  });
});
