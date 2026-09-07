/**
 * Card Settings must not offer what this card's issuer cannot do.
 * ─────────────────────────────────────────────────────────────────────────────
 * Three rows on one screen, reported together: "USD card doesn't support card pin if you read the
 * doc only verve… and again you see those card settings mak sure they are connected not just generic
 * mock".
 *
 * What each was actually doing, on a Swerv-issued USD card:
 *
 *   Card PIN               — opened a PIN pad, took four digits, then explained that the card issuer
 *                            holds no PIN for this card type so no machine will ask for it. The
 *                            capability was known before the first tap and was spent on wording.
 *   Connected Subscriptions— "Something went wrong on our side. Please try again, or contact support
 *                            if it keeps happening." Swerv has no merchant-token API, so the request
 *                            could never succeed. A deliberate UNSUPPORTED_OPERATION was being
 *                            laundered into a generic 500.
 *   Transactions           — the literal words "Invalid cardId". Our own validation message: the
 *                            route was the only card route keyed on the serial primary key while the
 *                            app holds the provider's card id string.
 *
 * None of it was mock data — the rows are real, and two of them were pointed at capabilities the
 * issuer does not have. These tests pin the capability declarations and the id contract, because
 * both are the kind of thing that decays silently.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

function read(...parts: string[]): string {
  return readFileSync(join(__dirname, "..", "..", ...parts), "utf8");
}
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const routes = stripComments(read("routes", "routes.ts"));
const swerv = stripComments(read("payment", "adapters", "SwervAdapter.ts"));
const shim = stripComments(read("card_provider_adapter.ts"));

describe("merchant billing access is declared, not attempted", () => {
  it("Swerv declares it cannot", () => {
    // Attempting the call to find out is what showed a customer an error on their own card screen.
    expect(swerv).toContain("readonly supportsMerchantTokens = false");
  });

  it("every adapter declares the capability explicitly, in either direction", () => {
    /*
     * This used to name the one adapter that declared `true`, so that the flag could not be read
     * as "nobody supports this, delete the feature". That adapter was deleted with its issuer on
     * 2026-09-07, and replacing it with "the remaining adapter says false" would pin the wrong
     * thing: the point was never which answer, it was that the answer is DECLARED rather than
     * discovered by attempting the call and showing the customer the error.
     *
     * So the assertion is now over every adapter. A new one that simply omits the field inherits
     * whatever the interface defaults to, which is exactly how a customer ends up with a
     * Connected Subscriptions row that 500s.
     */
    const adapters = ["SwervAdapter.ts", "PsbAdapter.ts", "FlutterwaveAdapter.ts"];
    for (const file of adapters) {
      const src = stripComments(read("payment", "adapters", file));
      expect(
        src,
        `${file} must declare supportsMerchantTokens explicitly — true or false, but stated`,
      ).toMatch(/readonly supportsMerchantTokens = (true|false)/);
    }
  });

  it("the capability is answered without a network call, like the PIN one", () => {
    // It is attached to every card in a list response; a provider round trip per card is not an
    // option, and that constraint is why this is declared rather than probed.
    expect(shim).toContain("export function merchantTokensSupported");
    expect(shim).toContain(".supportsMerchantTokens");
    const at = shim.indexOf("export function merchantTokensSupported");
    const body = shim.slice(at, shim.indexOf("\n}", at));
    expect(body).not.toContain("await");
  });

  it("every card says whether the feature exists for it", () => {
    const at = routes.indexOf("function toSafeCard");
    const body = routes.slice(at, routes.indexOf("\n  }", at));
    expect(body).toContain("supportsMerchantTokens: cardAdapter.merchantTokensSupported(");
  });

  it("the route answers 501 with a reason, not 500 'try again'", () => {
    /*
     * The customer-facing defect: `internalError` turned a known, non-retryable
     * UNSUPPORTED_OPERATION into "Something went wrong on our side. Please try again, or contact
     * support if it keeps happening" — asking them to retry the impossible and then to raise a
     * ticket about a feature their card does not have.
     */
    const at = routes.indexOf('app.get("/api/cards/:cardId/merchant-tokens"');
    expect(at).toBeGreaterThan(-1);
    const body = routes.slice(at, routes.indexOf("\n  });", at));
    expect(body).toContain('e?.code === "UNSUPPORTED_OPERATION"');
    expect(body).toContain("501");
    expect(body).toContain("NOT_AVAILABLE_FOR_THIS_CARD");
    // And it names the thing that DOES work instead.
    expect(body).toMatch(/freeze the/i);
  });
});

describe("the card transactions route accepts the id the app actually holds", () => {
  const handler = (() => {
    const at = routes.indexOf('app.get("/api/cards/:cardId/transactions"');
    return routes.slice(at, at + 2000);
  })();

  it("no longer rejects a provider card id as invalid", () => {
    /*
     * `parseInt("card_19Lrk…")` is NaN, and the guard answered 400 "Invalid cardId" — which the
     * screen rendered raw. Every sibling card route keys on `virtual_cards.card_id`; this one alone
     * demanded the serial primary key.
     */
    expect(handler).not.toContain('message: "Invalid cardId"');
    expect(handler).toContain("eq(virtualCards.cardId, rawCardId)");
  });

  it("still accepts the numeric id, for older clients and saved links", () => {
    expect(handler).toContain("eq(virtualCards.id, numericId)");
  });

  it("keeps the ownership scope in SQL", () => {
    // The fix widens which id identifies the card; it must not widen whose card it can be.
    expect(handler).toContain("eq(virtualCards.userId, userId)");
  });
});

describe("a card PIN is only offered where a terminal would ask for one", () => {
  it("stays NGN-only at the issuer", () => {
    // Settled fact from Swerv, not caution: there is no PIN-management API for USD Visa/Mastercard.
    expect(swerv).toContain('cardPinCurrencies = ["NGN"]');
    expect(swerv).not.toMatch(/cardPinCurrencies\s*=\s*\[[^\]]*"USD"/);
  });

  it("the naira PIN really does reach the issuer", () => {
    /*
     * The product owner asked to "make sure in naira the pin is reaching swerv so they can save it
     * the standard way". It does, and this pins it: the issuer is called BEFORE anything is stored
     * locally, so a refusal leaves the customer's existing PIN untouched.
     */
    expect(swerv).toMatch(/PATCH",\s*\n?\s*`\/cards\/\$\{encodeURIComponent\(cardId\)\}\/pin`/);
    const at = routes.indexOf('app.post("/api/cards/:cardId/pin/set"');
    const body = routes.slice(at, at + 6000);
    expect(body.indexOf("cardAdapter.setCardPin(")).toBeLessThan(body.indexOf("bcrypt.hash("));
  });

  it("both clients hide the row when the issuer holds no PIN", () => {
    /*
     * The capability was already exposed and was being used only to soften the COPY. A four-digit
     * code a customer is asked to choose, remember and confirm, which nothing they will ever touch
     * can validate, is a dead control rather than a feature needing careful wording.
     */
    const mobile = readFileSync(
      join(__dirname, "..", "..", "..", "..", "pulsepay-mobile", "app", "card-detail.tsx"),
      "utf8",
    );
    const web = readFileSync(
      join(__dirname, "..", "..", "..", "..", "pulsepay-web", "src", "pages", "VirtualCards.tsx"),
      "utf8",
    );
    for (const [name, src] of [["mobile", mobile], ["web", web]] as const) {
      expect(src, name).toMatch(/issuerHoldsPin === false \?\s*null/);
      expect(src, name).toMatch(/supportsMerchantTokens === false \?\s*null/);
    }
  });

  it("neither client reads the capabilities truthily", () => {
    /*
     * `=== false`, never a truthy check. A response from a server mid-deploy omits the field, and the
     * wrong default would hide a working feature on a naira card.
     *
     * Comments stripped first: the note in the screen explaining this rule quotes the negated form,
     * and without stripping this assertion fails against its own documentation.
     */
    const mobile = stripComments(
      readFileSync(
        join(__dirname, "..", "..", "..", "..", "pulsepay-mobile", "app", "card-detail.tsx"),
        "utf8",
      ),
    );
    expect(mobile).not.toMatch(/!card\.issuerHoldsPin/);
    expect(mobile).not.toMatch(/!card\.supportsMerchantTokens/);
  });
});

describe("card controls say where they are enforced", () => {
  it("does not imply the issuer applies them", () => {
    /*
     * Swerv exposes no per-card controls API, so online payments, contactless and the spending limit
     * are PulsePay's own checks on PulsePay's own paths. A customer switching online payments off and
     * believing the card had been disabled at the network would be relying on something we cannot
     * do. Freezing the card is the control that reaches the issuer, and it is one row above.
     */
    const mobile = readFileSync(
      join(__dirname, "..", "..", "..", "..", "pulsepay-mobile", "app", "card-detail.tsx"),
      "utf8",
    );
    expect(mobile).toContain("Limits and switches PulsePay applies to this card");
  });
});
