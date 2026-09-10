/**
 * A statement must name a card the way the customer recognises it.
 *
 * ## The report
 *
 * > "I am still getting debited 2 dollars when I only withdraw 1 dollar"
 *
 * The ledgers reconcile to the cent. Checked against the issuer's own ledger: two COMPLETED
 * withdrawals of 0.995 for two CONFIRMED rows carrying the same provider transaction ids, and the
 * issuer's card balance equal to ours. Nothing was debited twice.
 *
 * What the customer's transaction list actually showed was this:
 *
 *     Fund USD card ···6637 — $1.41 at ₦1421.00/$
 *     Withdraw from USD card ···6qzz
 *
 * Two identities for ONE card. The funding note used the masked PAN; the withdrawal note used
 * `cardId.slice(-4)`, and the internal identifier `card_19LrkAY4mmCYwPAJ6qzz` ends "6qzz". Somebody
 * who funds 6637 and then sees a withdrawal from 6qzz has every reason to conclude there is a second
 * card and that money left somewhere they did not authorise.
 *
 * So this is not a cosmetic defect. A statement that names the same card two different ways has
 * failed at its only job, and it cost two rounds of "money is missing" to find.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const codeOnly = (text: string) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/^\s*\/\/.*$/gm, " ")
    .replace(/^\s*\*.*$/gm, " ");

const WITHDRAWAL = codeOnly(readFileSync(join(__dirname, "..", "withdrawal.ts"), "utf8"));
const ROUTES = codeOnly(
  readFileSync(join(__dirname, "..", "..", "routes", "routes.ts"), "utf8"),
);

describe("the withdrawal statement names the customer's card", () => {
  it("does not label the movement with the internal identifier", () => {
    /*
     * The exact defect. `cardId.slice(-4)` produces a fragment of a database key — "6qzz" — which
     * appears on a bank statement as though it were a card number.
     */
    expect(WITHDRAWAL).not.toMatch(/card ···\$\{claimed\.cardId\.slice\(-4\)\}/);
  });

  it("uses the masked card number, digits only", () => {
    // The stored value is "•••• •••• •••• 6637", so the separators have to come out first.
    expect(WITHDRAWAL).toMatch(/maskedNumber/);
    expect(WITHDRAWAL).toMatch(/replace\(\/\\D\/g, ""\)\.slice\(-4\)/);
    expect(WITHDRAWAL).toMatch(/card ···\$\{cardLabel\}/);
  });

  it("resolves the label in ONE place, so a third statement string cannot regress", () => {
    /*
     * It was inline twice — the credit note and the reversal reason — and both were wrong the same
     * way. A shared helper is the reason a future third statement string gets it right by default.
     */
    expect(WITHDRAWAL).toMatch(/async function statementLast4\(/);
    const callSites = WITHDRAWAL.match(/statementLast4\(/g) ?? [];
    // The declaration plus both call sites.
    expect(callSites.length).toBeGreaterThanOrEqual(3);
  });

  it("still falls back to the internal id rather than printing nothing", () => {
    /*
     * A row whose masked number was never stored is the case the original line was reaching for. An
     * empty label — "Withdraw from USD card ···" — would be worse than an odd one.
     */
    expect(WITHDRAWAL).toMatch(/return digits \|\| cardId\.slice\(-4\)/);
  });

  it("the reversal reason is labelled the same way", () => {
    // The message shown when a customer is asked to give money back. Worse place to be vague.
    expect(WITHDRAWAL).toMatch(/reversed by issuer — card ···\$\{await statementLast4\(claimed\.cardId\)\}/);
  });

  it("agrees with how card FUNDING labels the same card", () => {
    /*
     * The property that was broken: two notes about one card, produced by two files, must identify it
     * the same way. Funding already used the masked PAN — that is how the mismatch became visible.
     */
    /*
     * The funding note is now built per currency (`fundingNote`), because a naira funding has no
     * rate to quote. Both branches still identify the card by its masked PAN, which is the
     * property under test — the label the customer recognises, not the internal card id.
     */
    expect(ROUTES).toMatch(/Fund NGN card ···\$\{last4Card\}/);
    expect(ROUTES).toMatch(/Fund USD card ···\$\{last4Card\}/);
  });
});
