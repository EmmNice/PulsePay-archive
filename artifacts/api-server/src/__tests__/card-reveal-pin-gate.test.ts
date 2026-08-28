/**
 * Revealing a card's full credentials requires the transaction PIN.
 *
 * ## What was wrong
 *
 * `GET /api/cards/:cardId/reveal` returned the full PAN and the CVV to anyone
 * holding a session cookie. The only PIN check was in the WEB CLIENT, as a gate
 * over the whole cards section — which is not a control at all: it is a branch in
 * JavaScript we hand to the browser, so anybody who actually wanted the
 * credentials could call the endpoint directly and never meet it.
 *
 * Meanwhile the same client-side gate made a customer who only wanted to look at a
 * card balance type a PIN they did not need to. The worst combination available: a
 * prompt that inconveniences honest customers and stops nobody.
 *
 * ## Why this endpoint in particular
 *
 * A full card number plus CVV is spendable anywhere on the internet. That makes
 * exporting it strictly more dangerous than the wallet transfers already sitting
 * behind `requirePinForDebit`, so it gets the same gate — which also means a stolen
 * session on its own is no longer enough to lift a customer's card credentials.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const routes = readFileSync(join(import.meta.dirname, "..", "routes", "routes.ts"), "utf8");

/** Comments stripped, so an explanation of the old behaviour cannot satisfy or fail a check. */
const codeOnly = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

describe("the reveal endpoint", () => {
  it("is a POST, so it can carry a PIN and is never cached", () => {
    /*
     * A GET with a body is not reliably transmitted, and this is not a cacheable
     * read — it hands out payment credentials, which must not sit in a proxy cache
     * or a browser history entry.
     */
    expect(routes).toContain('app.post("/api/cards/:cardId/reveal"');
  });

  it("enforces the transaction PIN server-side", () => {
    const handler = routes.slice(
      routes.indexOf('app.post("/api/cards/:cardId/reveal"'),
      routes.indexOf('app.get("/api/cards/:cardId/reveal"'),
    );
    expect(handler.length).toBeGreaterThan(200);
    /*
     * The same middleware that guards money-out.
     *
     * The scope argument is asserted too. `requirePinForDebit` takes the scope a
     * biometric grant must have been minted for, defaulting to "transfer" — and a
     * reveal accepting a transfer-scoped grant would mean a Face ID prompt shown
     * for "send ₦5,000" could also hand over the full card number. The scope is
     * what keeps one authorisation from meaning another.
     */
    expect(handler).toContain('requirePinForDebit(getUserId, "card_reveal")');
  });

  it("still scopes the card to its owner", () => {
    /*
     * The PIN gate is in addition to ownership, not instead of it. A PIN proves who
     * is asking; it does not say which cards are theirs.
     */
    const handler = routes.slice(
      routes.indexOf('app.post("/api/cards/:cardId/reveal"'),
      routes.indexOf('app.get("/api/cards/:cardId/reveal"'),
    );
    expect(handler).toContain("eq(virtualCards.userId, userId)");
  });

  it("records that a reveal happened, without recording the credentials", () => {
    /*
     * The fact of a reveal is what a customer disputing a fraudulent charge needs,
     * and what shows whether a stolen session was used to lift a PAN. The
     * credentials themselves must never be logged — that is the PCI violation this
     * endpoint is otherwise careful to avoid.
     */
    const handler = routes.slice(
      routes.indexOf('app.post("/api/cards/:cardId/reveal"'),
      routes.indexOf('app.get("/api/cards/:cardId/reveal"'),
    );
    expect(handler).toContain('logSecurityEvent("card_credentials_revealed"');

    const logCall = handler.slice(handler.indexOf('logSecurityEvent("card_credentials_revealed"'));
    const logBlock = logCall.slice(0, logCall.indexOf("});"));
    for (const forbidden of ["fullNum", "cvvVal", "fullCardNumber", "cvv:"]) {
      expect(logBlock, `the audit entry must not carry ${forbidden}`).not.toContain(forbidden);
    }
  });

  it("answers the retired GET with an explanation rather than a 404", () => {
    /*
     * A 404 on a route that used to work reads as "your card is missing" — the most
     * alarming possible message for somebody looking at their own card. An older
     * client build gets a sentence telling them what to do.
     */
    expect(routes).toContain('app.get("/api/cards/:cardId/reveal"');
    const retired = routes.slice(routes.indexOf('app.get("/api/cards/:cardId/reveal"'));
    const window = retired.slice(0, 1400);
    expect(window).toContain("status(410)");
    expect(window).toContain("CARD_REVEAL_METHOD_CHANGED");
    /*
     * And a machine-readable flag, so a client can show its own update prompt rather
     * than a bare failure. A customer reported this response arriving inside a native
     * "Error / OK" dialog: that dialog came from a build that predates the POST-with-PIN
     * change, and no wording here can fix an installed binary — but the next client to
     * receive it can at least tell a version problem from a card problem.
     */
    expect(window).toContain("updateRequired: true");
    expect(window).toContain("Update PulsePay to view them");
  });

  it("keeps credentials out of caches", () => {
    const handler = routes.slice(
      routes.indexOf('app.post("/api/cards/:cardId/reveal"'),
      routes.indexOf('app.get("/api/cards/:cardId/reveal"'),
    );
    expect(handler).toContain("no-store");
  });

  it("never fabricates a PAN or a CVV", () => {
    /*
     * Pre-existing behaviour worth pinning while this handler is being edited: a
     * previous version invented digits for any card missing them, persisted them,
     * and returned them as the customer's credentials. Every payment with those
     * numbers fails, and they are indistinguishable from real ones.
     */
    const handler = codeOnly(
      routes.slice(
        routes.indexOf('app.post("/api/cards/:cardId/reveal"'),
        routes.indexOf('app.get("/api/cards/:cardId/reveal"'),
      ),
    );
    expect(handler).toContain("CARD_DETAILS_UNAVAILABLE");
    // The CVV is omitted rather than defaulted when the issuer does not supply it.
    expect(handler).toContain("cvvAvailable");
  });
});

describe("the clients send the PIN they collect", () => {
  it("web posts the PIN with the fund request", () => {
    /*
     * The web fund flow collected no PIN at all, while the route requires one — so
     * funding was refused with PIN_REQUIRED for every customer who had a PIN. They
     * saw a generic failure and no way to understand it.
     */
    const web = readFileSync(
      join(import.meta.dirname, "..", "..", "..", "pulsepay-web", "src", "pages", "VirtualCards.tsx"),
      "utf8",
    );
    const fundMutation = web.slice(web.indexOf("const fundMutation = useMutation({"));
    expect(fundMutation.slice(0, 1600)).toContain("pin,");
  });

  it("web no longer gates the whole cards section behind a PIN", () => {
    const web = codeOnly(
      readFileSync(
        join(import.meta.dirname, "..", "..", "..", "pulsepay-web", "src", "pages", "VirtualCards.tsx"),
        "utf8",
      ),
    );
    // The blanket gate and its dead duplicate are both gone.
    expect(web).not.toContain("function PinGate(");
    expect(web).not.toMatch(/if\s*\(hasPin\s*&&\s*!pinUnlocked\)/);
    // Replaced by a prompt raised at the point of the action.
    expect(web).toContain("PinConfirmSheet");
  });
});
