/**
 * server/__tests__/card-creation-pin.test.ts
 * ─────────────────────────────────────────────────────────────────────────────
 * Issuing a card takes the transaction PIN, behind a rate limiter, on both clients.
 *
 * ## The gap this closes
 *
 * `POST /api/cards/create` was the last money-out route in the product with no PIN on it. It
 * debits a non-refundable issuance fee from the wallet and, for a dollar card, enrols the
 * customer in a recurring monthly maintenance charge — so a live session could spend their
 * money and commit them to a subscription without proving anything at all.
 *
 * It survived the earlier audit that gated every other money route because it reads as
 * "creating a thing" rather than "spending money". `transaction-pin-is-mandatory.test.ts` now
 * enumerates it, which is the permanent guard; this file covers the three specifics that
 * enumeration cannot express.
 *
 * ## Why `financialLimiter` is not optional, and why order matters
 *
 * Adding a PIN gate turns a route into one that SPENDS transfer-PIN attempts. Without a limiter
 * ahead of it, the endpoint becomes a denial-of-service against the account's own owner: fire
 * wrong PINs until the 24-hour money-out lock trips, and the customer loses transfers entirely.
 * A limiter placed AFTER the gate is worse than useless — it only rejects requests that have
 * already burnt an attempt.
 *
 * ## Why its own scope
 *
 * `card_create` rather than reusing `card_fund`. A grant is what the customer authorised, and
 * these are different acts: funding moves their own money onto a card they already hold, while
 * this buys a card and signs them up to a recurring fee. Reusing the scope would let a grant
 * minted for a top-up quietly authorise the purchase.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (relative: string) => readFileSync(join(__dirname, "..", relative), "utf8");
const codeOnly = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

const ROUTES = codeOnly(read("routes/routes.ts"));

/** The single registration line for the create route. */
const registration = (() => {
  const at = ROUTES.indexOf('app.post("/api/cards/create"');
  expect(at, "the create route registration was not found").toBeGreaterThan(-1);
  return ROUTES.slice(at, ROUTES.indexOf("\n", at));
})();

describe("POST /api/cards/create is PIN-gated", () => {
  it("carries requirePinForDebit with the card_create scope", () => {
    expect(registration).toContain('requirePinForDebit(getUserId, "card_create")');
  });

  it("does not reuse the card funding scope", () => {
    /*
     * Reusing `card_fund` would let a biometric or passkey grant the customer minted to top up
     * a card also authorise buying one, plus its recurring fee. Scopes exist precisely because
     * the customer saw one action described and agreed to that one.
     */
    expect(registration).not.toContain('requirePinForDebit(getUserId, "card_fund")');
  });

  it("puts financialLimiter BEFORE the gate", () => {
    const limiterAt = registration.indexOf("financialLimiter");
    const gateAt = registration.indexOf("requirePinForDebit");
    expect(limiterAt, "financialLimiter is missing from a route that spends PIN attempts").toBeGreaterThan(-1);
    expect(limiterAt).toBeLessThan(gateAt);
  });

  it("proves authorisation before creating a replayable idempotency record", () => {
    // Matching `/fund` and `/withdraw`: the gate runs first, so a replay cannot be minted by an
    // unauthorised caller.
    expect(registration.indexOf("requirePinForDebit")).toBeLessThan(
      registration.indexOf("idempotent("),
    );
  });

  it("keeps the guards it already had", () => {
    // The PIN is an addition, not a replacement. Losing any of these while adding it would trade
    // one control for another.
    for (const middleware of ["isAuthenticated", "checkSuspension", "requireNoPnd", "requireFundingAccount", "idempotent("]) {
      expect(registration, `${middleware} was dropped`).toContain(middleware);
    }
  });
});

describe("card_create is a known scope everywhere it has to be", () => {
  /*
   * Four separate unions declare it, deliberately kept separate so the clients can evolve
   * independently. That independence is also how one gets forgotten: a scope the server accepts
   * but a client cannot name produces a biometric prompt that mints a grant the server rejects,
   * which looks like a broken fingerprint reader rather than a missing string.
   */
  it("the server's biometric scopes", () => {
    expect(codeOnly(read("biometricPin.ts"))).toContain('"card_create"');
  });

  it("the server's WebAuthn scopes", () => {
    expect(codeOnly(read("webauthn.ts"))).toContain('"card_create"');
  });

  it("the mobile client", () => {
    const mobile = codeOnly(
      readFileSync(
        join(__dirname, "..", "..", "..", "pulsepay-mobile", "lib", "biometricPinAuth.ts"),
        "utf8",
      ),
    );
    expect(mobile).toContain('"card_create"');
  });

  it("the web client", () => {
    const web = codeOnly(
      readFileSync(
        join(__dirname, "..", "..", "..", "pulsepay-web", "src", "lib", "webauthn.ts"),
        "utf8",
      ),
    );
    expect(web).toContain('"card_create"');
  });
});

describe("both clients actually send the PIN", () => {
  /*
   * The half that a server-side test cannot see, and the half that breaks a live app. A gate the
   * client does not feed makes card creation fail with PIN_REQUIRED for everybody — and the web
   * app is the easier one to forget, because it is not the one being demonstrated.
   */
  it("mobile sends it with the request rather than verifying it first", () => {
    const create = codeOnly(
      readFileSync(
        join(__dirname, "..", "..", "..", "pulsepay-mobile", "app", "create-card.tsx"),
        "utf8",
      ),
    );
    const post = create.slice(create.indexOf("api.post('/api/cards/create'"));
    const body = post.slice(0, post.indexOf("});"));
    expect(body).toContain("...(pin ? { pin } : {})");
    expect(body).toContain("biometricAuthorization");
    // The review sheet every other money flow uses, with the right scope.
    expect(create).toContain('biometricScope="card_create"');
    expect(create).toContain("<CheckoutSheet");
  });

  it("web sends `pin`, not `transferPin`", () => {
    /*
     * The exact mistake worth pinning. `requirePinForDebit` reads `req.body.pin`; card
     * TERMINATION reads `transferPin` because it calls `checkPinForDebit` directly. Copying the
     * terminate call site — the nearest example in the same file — sends the wrong key and
     * produces `PIN_REQUIRED` on a screen where the customer plainly just typed one.
     */
    const web = codeOnly(
      readFileSync(
        join(__dirname, "..", "..", "..", "pulsepay-web", "src", "pages", "VirtualCards.tsx"),
        "utf8",
      ),
    );
    const mutation = web.slice(web.indexOf("const createMutation"));
    const body = mutation.slice(0, mutation.indexOf("onSuccess"));
    expect(body).toContain("...(pin ? { pin } : {})");
    expect(body).not.toContain("transferPin");
  });

  it("web holds the button until four digits are in", () => {
    /*
     * The server would refuse a short PIN anyway, but that refusal costs one of only four
     * attempts. Four typos lock money-out for 24 hours, so a client-side length check is not
     * belt-and-braces here — it is the difference between a typo and a lockout.
     */
    const web = codeOnly(
      readFileSync(
        join(__dirname, "..", "..", "..", "pulsepay-web", "src", "pages", "VirtualCards.tsx"),
        "utf8",
      ),
    );
    expect(web).toContain("createPin.length !== 4");
  });

  it("web gates the passkey prompt on intent, not on mount", () => {
    // The dialog's contents mount before the customer has asked for anything; an ungated
    // `WebauthnStepUpChrome` fires the OS prompt on mount, which reads as the app demanding a
    // fingerprint out of nowhere.
    const web = readFileSync(
      join(__dirname, "..", "..", "..", "pulsepay-web", "src", "pages", "VirtualCards.tsx"),
      "utf8",
    );
    const chrome = web.slice(web.indexOf('scope="card_create"'));
    expect(chrome.slice(0, 300)).toContain("enabled={confirmCreate}");
  });
});

describe("a customer with no PIN is sent to set one", () => {
  it("mobile routes PIN_SETUP_REQUIRED rather than showing a raw error", () => {
    /*
     * Newly reachable. This route took no PIN before, so a customer who had never set one could
     * buy a card; the server refuses that now. `describePinOutcome` is the shared classifier the
     * bill flows and both transfers use, rather than a fourth local opinion about which codes
     * mean "retry the PIN".
     */
    const create = codeOnly(
      readFileSync(
        join(__dirname, "..", "..", "..", "pulsepay-mobile", "app", "create-card.tsx"),
        "utf8",
      ),
    );
    expect(create).toContain("describePinOutcome(err, 'card')");
    expect(create).toContain("outcome.sendToPinSetup");
    expect(create).toContain("outcome.keepPinOpen");
  });
});
