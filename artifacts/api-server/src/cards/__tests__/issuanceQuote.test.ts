/**
 * A USD card was priced in dollars and charged in naira, and nobody was shown the naira.
 *
 * ## What the create flow did
 *
 * `POST /api/cards/create` computed `issuanceFeeNgn(db, currency)` — the USD price times the
 * operator's rate — and debited that. Both create screens showed only `$3`. So the customer
 * confirmed a dollar figure and a different-looking number left their wallet, and the naira
 * amount appeared for the first time on their statement, after the money had gone.
 *
 * Mobile's fee row had even carried `$3 (≈ ₦4,950.00)` at one point and it was deliberately
 * removed, with a comment: a static naira figure "dates the moment it is rendered". That
 * objection was correct about a static figure. It is answered by a live one.
 *
 * ## Why the guarantee is a price check and not a clock
 *
 * The obvious design is a stored quote with an id that the create request redeems. That needs a
 * table, a sweeper, and a policy for a redemption arriving a second late — and it still would not
 * protect the customer, because what hurts them is being charged a price they did not see, not
 * being charged against an old timestamp.
 *
 * So the quote's `expiresAt` is a refresh hint for the client, and the server's guarantee is that
 * `create` recomputes and refuses when its own figure disagrees with the one the client displayed.
 * That is strictly stronger than a TTL in both directions: a stale quote at an unchanged price is
 * harmless and is accepted, while a five-second-old quote at a changed price is rejected.
 *
 * These tests pin the wiring. The arithmetic and the expiry live in `fees.test.ts`.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const REPO = path.resolve(__dirname, "..", "..", "..", "..", "..");

function read(rel: string): string {
  return fs.readFileSync(path.join(REPO, rel), "utf8").replace(/\r\n/g, "\n");
}

/**
 * Comments stripped before any source assertion.
 *
 * These files carry long docblocks that quote the very code being asserted, so a naive
 * `toContain` passes against the explanation of a fix that was later reverted.
 */
function codeOnly(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const ROUTES = codeOnly(read("artifacts/api-server/src/routes/routes.ts"));
const WEB = codeOnly(read("artifacts/pulsepay-web/src/pages/VirtualCards.tsx"));
const MOBILE = codeOnly(read("artifacts/pulsepay-mobile/app/create-card.tsx"));

/** The create handler only, so a match in the funding handler cannot satisfy these. */
const CREATE = ROUTES.slice(
  ROUTES.indexOf('app.post("/api/cards/create"'),
  ROUTES.indexOf('app.get("/api/cards/:cardId/transactions"') > 0
    ? ROUTES.indexOf('app.get("/api/cards/:cardId/transactions"')
    : ROUTES.indexOf('app.post("/api/cards/create"') + 20000,
);

describe("the quote endpoint", () => {
  it("exists and is authenticated", () => {
    expect(ROUTES).toContain('app.get("/api/cards/issuance-quote", isAuthenticated');
  });

  it("delegates to cardFees rather than doing its own arithmetic", () => {
    const handler = ROUTES.slice(
      ROUTES.indexOf('app.get("/api/cards/issuance-quote"'),
      ROUTES.indexOf('app.get("/api/cards/fx"'),
    );
    expect(handler).not.toBe("");
    expect(handler).toContain("cardFees.issuanceQuote(db, currency)");
    // The rate must never be read or multiplied here — fx.test.ts enforces the same rule
    // globally for routes.ts, and this pins it for the new handler specifically.
    expect(handler).not.toMatch(/fx_base_rate/);
    expect(handler).not.toMatch(/\*\s*rate|rate\s*\*/);
  });

  it("normalises the currency the same way the create handler does", () => {
    /*
     * Two different readings of the same parameter is how you quote one card and create another.
     * Create treats anything that is not NGN as USD; so does this.
     */
    const handler = ROUTES.slice(
      ROUTES.indexOf('app.get("/api/cards/issuance-quote"'),
      ROUTES.indexOf('app.get("/api/cards/fx"'),
    );
    expect(handler).toContain('raw === "NGN" ? "NGN" : "USD"');
  });
});

describe("the create handler", () => {
  it("was located", () => {
    expect(CREATE).not.toBe("");
    expect(CREATE.length).toBeGreaterThan(500);
  });

  it("quotes ONCE and uses that figure for the charge", () => {
    /*
     * It used to call `issuanceFeeNgn`, which recomputes from the price and the rate and returns
     * only the total. The customer is now shown the rate too, and the ledger records it, so the
     * naira and the rate that produced it have to come from one read — otherwise an operator
     * rate change landing between two reads produces a row whose figures disagree.
     */
    expect(CREATE).toContain("cardFees.issuanceQuote(db, normalizedCurrency)");
    expect(CREATE).toContain("const issuanceFee = issuance.amountNgn");
    // The old two-read path must not come back.
    expect(CREATE).not.toContain("cardFees.issuanceFeeNgn(db, normalizedCurrency)");
  });

  it("checks the displayed price before taking any money", () => {
    /*
     * Order is the whole guarantee. A drift check after the debit would be a refund path, not a
     * refusal — and the customer would have been charged the price they did not agree to first.
     */
    const guardIdx = CREATE.indexOf("issuancePriceAgrees");
    const debitIdx = CREATE.indexOf("wallets.balance} - ");
    expect(guardIdx).toBeGreaterThan(-1);
    expect(debitIdx).toBeGreaterThan(-1);
    expect(guardIdx).toBeLessThan(debitIdx);
  });

  it("refuses with a distinct code and hands back the fresh quote", () => {
    expect(CREATE).toContain('code: "CARD_PRICE_CHANGED"');
    // The new quote must be returned, or the client has nothing to re-render.
    expect(CREATE).toMatch(/CARD_PRICE_CHANGED[\s\S]{0,300}quote: issuance/);
  });

  it("keeps the check OPTIONAL, so older clients still work", () => {
    /*
     * Absence means "no preview was shown", not "any price is acceptable". A mandatory field
     * would break every existing client the moment this shipped.
     */
    expect(CREATE).toContain("req.body?.expectedNgn === undefined ? null");
    expect(CREATE).toMatch(/expectedNgn !== null &&/);
  });

  it("snapshots the rate on the issuance ledger row", () => {
    /*
     * The columns already existed and issuance never wrote them, so a USD issuance row stored
     * `-3.00` in dollars and neither the naira paid nor the rate. Funding has snapshotted this
     * since the columns were added.
     */
    expect(CREATE).toMatch(/sourceAmountNgn: issuanceFee\.toFixed\(2\)/);
    expect(CREATE).toMatch(/fxBaseRate: issuance\.baseRate\.toFixed\(4\)/);
  });

  it("writes no rate at all for an NGN card", () => {
    // Priced natively in naira: there is no conversion, and a zero would read as
    // "converted at a rate of nothing".
    expect(CREATE).toMatch(/issuance\.baseRate !== null[\s\S]{0,400}: \{\}/);
  });

  it("records the zero markup explicitly rather than omitting it", () => {
    // So a reader can tell "no markup by design" from "markup forgotten".
    expect(CREATE).toContain('fxMarkupRate: "0.000000"');
    expect(CREATE).toContain('fxSpreadNgn: "0.00"');
  });
});

describe("both clients quote, display and re-check", () => {
  const clients: ReadonlyArray<{ name: string; src: string }> = [
    { name: "web", src: WEB },
    { name: "mobile", src: MOBILE },
  ];

  it.each(clients)("$name fetches the quote separately from the cached price list", ({ src }) => {
    /*
     * `/api/cards/pricing` is a price list and both clients cache it — mobile for five minutes.
     * That is right for a price list and wrong for a figure somebody is about to be charged.
     */
    expect(src).toContain("/api/cards/issuance-quote");
    expect(src).toMatch(/staleTime: 0/);
  });

  it.each(clients)("$name re-fetches on an interval, so the figure cannot go stale on screen", ({ src }) => {
    expect(src).toMatch(/refetchInterval: 60_000/);
  });

  it.each(clients)("$name keys the quote on the selected currency", ({ src }) => {
    // Otherwise switching NGN↔USD briefly shows the other card's price.
    expect(src).toMatch(/issuance-quote['"`,\s\]]*,\s*(newCurrency|currency)/);
  });

  it.each(clients)("$name sends back the figure it displayed", ({ src }) => {
    expect(src).toMatch(/expectedNgn:\s*(issuanceQuote|quote)\.amountNgn/);
  });

  it.each(clients)("$name handles CARD_PRICE_CHANGED distinctly from a generic failure", ({ src }) => {
    /*
     * The fix is "look at the new number", not "try again" — generic retry copy would have the
     * customer re-submitting against a price that will keep being rejected.
     */
    expect(src).toContain("CARD_PRICE_CHANGED");
    expect(src).toMatch(/invalidateQueries\(\{ queryKey: \[['"]\/?api\/cards\/issuance-quote['"]\]|invalidateQueries\(\{ queryKey: \['cards-issuance-quote'\]/);
  });

  it.each(clients)("$name shows the naira amount and the rate before confirming", ({ src }) => {
    expect(src).toMatch(/text-issuance-ngn/);
    expect(src).toMatch(/text-issuance-rate/);
  });

  /*
   * Asserted per client rather than with one shared pattern.
   *
   * They format naira differently — web interpolates `₦` with `toLocaleString`, mobile calls its
   * `naira()` helper — so a single regex covering both would have to be loose enough to match
   * almost anything. Two precise assertions say more than one vague one.
   */
  it("web names the naira figure on the paying action", () => {
    // The button used to say "Confirm & Pay $3" while a different number left the wallet.
    expect(WEB).toContain("Confirm & Pay ₦${issuanceQuote.amountNgn");
  });

  it("mobile names the naira figure on the paying action", () => {
    /*
     * The requirement is unchanged; where it is satisfied moved.
     *
     * This used to assert the button label read "Confirm & Pay ${naira(quote.amountNgn)}". Mobile
     * now reviews and authorises in `CheckoutSheet` — the same sheet as the transfers and bill
     * flows — because card creation gained a transaction-PIN gate and needed somewhere to collect
     * one. That sheet renders `amount` as its headline figure, above the keypad, so the naira sum
     * is larger and closer to the confirming action than it ever was on a button.
     *
     * What matters is that the figure passed to it is NAIRA, converted from the quote, since naira
     * is what leaves the wallet. A dollar card priced "$3" that debits ₦4,800 must be confirmed
     * against the ₦4,800.
     */
    expect(MOBILE).toContain("amount={priceRows().amountNgn}");
    expect(MOBILE).toContain("currency === 'USD' && quote ? quote.amountNgn");
    // And the dollar price is still shown, as the row describing what is being bought.
    expect(MOBILE).toContain("label: 'Issuance fee', value: priced");
  });

  it("both still fall back to the dollar price when the quote has not loaded", () => {
    /*
     * The button must never be blank or say "Confirm & Pay undefined" on a slow network. The
     * dollar price comes from the cached price list, so it is available immediately — and
     * `expectedNgn` is omitted in that state, so the server simply does not run the check
     * rather than comparing against nothing.
     */
    expect(WEB).toContain("Confirm & Pay ${issuancePriced}");
    /*
     * Mobile's fallback is now numeric rather than textual, because the sheet takes a number.
     * `issuance.amountNgn` comes from the cached price list, so it is available immediately when
     * the live quote has not landed — and `expectedNgn` is still omitted in that state, so the
     * server skips the drift check rather than comparing against nothing.
     */
    expect(MOBILE).toContain("(issuance?.amountNgn ?? 0)");
  });

  it("mobile does not silently contradict the comment that removed the naira figure", () => {
    /*
     * That comment argued a static naira figure "dates the moment it is rendered" and that
     * appending it wrapped the row onto three lines. Both objections stand; the naira is on its
     * OWN row now, from a live quote. Leaving the old comment in place next to the thing it
     * argues against would mislead the next reader.
     */
    const raw = read("artifacts/pulsepay-mobile/app/create-card.tsx");
    expect(raw).not.toContain("A USD card is priced in dollars, full stop.");
    expect(raw).toContain("It has its own row below");
  });

  it("neither client computes the naira from a rate itself", () => {
    /*
     * The single-rate-authority rule, applied to the clients. A client multiplying a rate by a
     * price is a second implementation of the pricing arithmetic, and it will disagree with the
     * server on rounding — which is exactly what `fx.test.ts` already pins for the funding
     * preview. The naira figure is quoted, never derived.
     */
    for (const { name, src } of clients) {
      expect(src, `${name} must not multiply by a rate`).not.toMatch(
        /amountUsd\s*\*\s*\w*[Rr]ate|baseRate\s*\*\s*/,
      );
    }
  });
});
