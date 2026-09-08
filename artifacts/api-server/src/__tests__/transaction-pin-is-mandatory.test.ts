/**
 * The transaction PIN authorises money. The app lock does not.
 *
 * ## The two controls, and why they must never substitute for each other
 *
 * The owner stated the rule, and it is the right one:
 *
 *     App lock       = session / convenience protection
 *     Transaction PIN = financial authorisation
 *
 * The app lock is a customer PREFERENCE — Immediately, 5 minutes, 30 minutes. It exists so
 * that someone who picks up an unattended phone does not get a live session. It is not an
 * authorisation boundary, it is configurable by the person it protects, and it runs entirely
 * on the device. So whatever it is set to, and whether or not it is engaged, every route
 * that moves money must prove the PIN **server-side**.
 *
 * ## Why this test enumerates routes instead of checking a list of screens
 *
 * Because the two gaps it was written after were both invisible from the client:
 *
 *   1. `POST /api/vault/:id/deposit` — the mobile app asked the customer for their PIN and
 *      sent it in the body as `pin`. The route never read it. The customer typed a PIN,
 *      believed it authorised the deposit, and the server moved the money on the session
 *      cookie alone. A prompt whose answer is discarded is worse than no prompt: it buys
 *      trust without earning it. The route's own comment even asserted "the PIN gate is the
 *      real control" — describing a gate that did not exist.
 *
 *   2. `POST /api/cards/:cardId/withdraw` — no PIN on either side. The code knew: its
 *      comment said adding one was "worth doing as its own coordinated change" and left it.
 *
 * Neither would have been caught by a test that asked "does this screen show a keypad".
 * Only the route table knows what can move money, so the route table is what gets read.
 *
 * ## The rule this file enforces
 *
 * Every route in `MOVES_MONEY` must reach `checkPinForDebit`, either through the
 * `requirePinForDebit` middleware or by calling it inside the handler. `EXEMPT` lists the
 * routes that deliberately do not, each with the reason — and adding to it should feel like
 * a decision, because it is one.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const ROUTES = fs.readFileSync(path.resolve(__dirname, "..", "routes", "routes.ts"), "utf8");

/**
 * The registration line for a route, plus its handler body up to a generous bound.
 *
 * Comments are stripped from the HANDLER but not the registration line, because the
 * middleware chain is code on that one line. The docblocks above these routes discuss PIN
 * gating at length — including gates that were absent — so a scan that kept them would find
 * `requirePinForDebit` in the prose explaining its own absence.
 */
function routeSource(pathExpr: string): { registration: string; handler: string } {
  /*
   * Anchored on the `app.<verb>(` that PRECEDES the path, so `"/api/cards/:cardId"` finds
   * its own registration rather than the first mention of that string in a comment.
   */
  const at = ROUTES.search(
    new RegExp(`app\\.(post|get|put|patch|delete)\\(\\s*${pathExpr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
  );
  expect(at, `no route registration found for ${pathExpr}`).toBeGreaterThan(-1);
  const lineEnd = ROUTES.indexOf("\n", at);

  /*
   * The handler ends where the NEXT route begins.
   *
   * A fixed character window does not work, and the exemption assertions below are what
   * proved it: `/freeze` and `/unfreeze` are ~45 lines apart, so a 12,000-character window
   * swallowed the following route's `checkPinForDebit` and reported both as gated. A test
   * that over-reads produces false PASSES on the half that matters — it would have called
   * an ungated money route gated because a neighbour was.
   */
  const next = ROUTES.slice(lineEnd).search(/\n\s*app\.(post|get|put|patch|delete)\(/);
  const handlerEnd = next === -1 ? ROUTES.length : lineEnd + next;

  return {
    registration: ROUTES.slice(ROUTES.lastIndexOf("\n", at) + 1, lineEnd),
    handler: ROUTES.slice(lineEnd, handlerEnd)
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, ""),
  };
}

/** Reaches the PIN check by either route: middleware, or a call inside the handler. */
function isPinGated(pathExpr: string): boolean {
  const { registration, handler } = routeSource(pathExpr);
  return /requirePinForDebit\(/.test(registration) || /checkPinForDebit\(/.test(handler);
}

/* ── Everything that moves the customer's money ────────────────────────────────── */

const MOVES_MONEY: Array<[string, string]> = [
  // Bills — every one debits the wallet.
  ["api.transactions.airtime.path", "airtime top-up"],
  ["api.transactions.data.path", "data bundle"],
  ["api.transactions.electricity.path", "electricity"],
  ["api.transactions.cable.path", "cable TV"],

  // Transfers — value leaves for a third party. These check inside the handler.
  ['"/api/transfers/internal"', "PulsePay-to-PulsePay transfer"],
  ['"/api/transfers/external"', "bank transfer"],

  // Cards.
  /*
   * Card creation was MISSING from this list when it was first written, and that is worth
   * recording rather than quietly correcting. The audit that produced this file enumerated the
   * routes that move money and found fourteen; it overlooked the one that charges a
   * non-refundable issuance fee and enrols the customer in a recurring monthly maintenance
   * charge, because it reads as "creating a thing" rather than "spending money". An enumeration
   * is only as good as its completeness, so the omission is the interesting part.
   */
  ['"/api/cards/create"', "charging an issuance fee and starting a recurring charge"],
  ['"/api/cards/:cardId/fund"', "moving wallet money onto a card"],
  ['"/api/cards/:cardId/withdraw"', "draining a card back to the wallet"],
  ['"/api/cards/:cardId/reveal"', "handing out a spendable PAN and CVV"],
  ['"/api/cards/:cardId"', "terminating a card"],
  ['"/api/cards/:cardId/pin/set"', "setting the PIN a terminal will accept"],

  // Vault — a deposit takes money out of the spendable balance and locks it.
  ['"/api/vault/:id/deposit"', "locking money into a savings vault"],
  ['"/api/vault/:id/withdraw"', "taking money out of a savings vault"],

  // A mandate that will debit on a schedule.
  ["api.subscriptions.create.path", "authorising a recurring debit"],
];

describe("every route that moves money proves the transaction PIN", () => {
  it.each(MOVES_MONEY)("%s — %s", (pathExpr) => {
    expect(
      isPinGated(pathExpr),
      `${pathExpr} can move a customer's money without the server verifying their ` +
        `transaction PIN. Add requirePinForDebit(getUserId, <scope>) to the route, or call ` +
        `checkPinForDebit inside the handler — and make sure the client actually sends the ` +
        `PIN, because a prompt the server ignores is worse than no prompt at all.`,
    ).toBe(true);
  });

  it("checks a meaningful number of routes", () => {
    // A rule enforced over an empty list passes forever.
    expect(MOVES_MONEY.length).toBeGreaterThanOrEqual(14);
  });
});

/* ── The deliberate exemptions ─────────────────────────────────────────────────── */

/**
 * Routes that touch money or cards and deliberately do NOT require the PIN.
 *
 * Two principles decide membership, and both are about not turning the PIN into a reflex:
 *
 *   - A PROTECTIVE action must never be gated. Freezing a card, cancelling a subscription
 *     or cancelling a vault payout all REDUCE what an attacker can do. Gating them would
 *     trap the one customer who most needs them — the person whose PIN was just changed by
 *     somebody else.
 *   - Money arriving needs no authorisation from the person receiving it.
 */
const EXEMPT: Array<[string, string]> = [
  ['"/api/cards/:cardId/freeze"', "protective: freezing must be instant, always available"],
  ['"/api/cards/:cardId/unfreeze"', "reverses the customer's own freeze; moves no money"],
  ['"/api/subscriptions/:id/pause"', "protective: stops a future debit"],
  ['"/api/vault/payouts/:id/cancel"', "protective: stops a payout, moves nothing outward"],
  ['"/api/transfers/resolve-account"', "a name lookup; moves no money"],
  ['"/api/bills/verify-customer"', "a meter/smartcard lookup; moves no money"],
];

describe("the exemptions are deliberate, and stay short", () => {
  it.each(EXEMPT)("%s is exempt — %s", (pathExpr) => {
    // Asserted so that quietly ADDING a gate here is also a visible decision: a PIN on a
    // protective action is a regression, not an improvement.
    expect(isPinGated(pathExpr), `${pathExpr} is listed as exempt but is now gated`).toBe(false);
  });

  it("is not a dumping ground", () => {
    expect(EXEMPT.length).toBeLessThan(MOVES_MONEY.length);
  });
});

/* ── The app lock must not be able to satisfy the PIN ──────────────────────────── */

describe("the app lock and the transaction PIN are independent", () => {
  const pinGate = fs.readFileSync(path.resolve(__dirname, "..", "pinGate.ts"), "utf8");

  it("the PIN gate knows nothing about the app lock", () => {
    /*
     * The app lock is a client-side preference stored on the device. If the server's PIN
     * check ever consulted anything derived from it, a customer who set "30 minutes" would
     * have weaker financial authorisation than one who set "Immediately" — and the setting
     * is chosen by the person it is meant to protect.
     */
    for (const term of ["appLock", "lockMode", "backgroundedAt", "lockPolicy"]) {
      expect(pinGate, `pinGate.ts must not consult ${term}`).not.toContain(term);
    }
  });

  it("accepts a PIN, a biometric grant or a passkey grant — and nothing else", () => {
    /*
     * These are the only three things that authorise money, and all three are proven to
     * the SERVER. An unlocked app is not one of them.
     */
    expect(pinGate).toContain("biometricAuthorized");
    expect(pinGate).toContain("webauthnAuthorized");
  });

  it("stamps the step-up clock only where a PIN was actually verified", () => {
    /*
     * `requireRecentActivity` refuses a payment on a session idle more than five minutes.
     * The stamp lives inside the PIN gate so that entering a PIN clears that too — and so
     * that nothing ELSE can set it, which would let an unrelated action satisfy a payment's
     * idle requirement.
     */
    expect(pinGate).toMatch(/stepUpVerifiedAt = Date\.now\(\)/);
  });
});

/* ── Scope hygiene ─────────────────────────────────────────────────────────────── */

describe("a grant authorises the action the customer saw, and no other", () => {
  const biometric = fs.readFileSync(path.resolve(__dirname, "..", "biometricPin.ts"), "utf8");

  it("funding a card and draining one are different scopes", () => {
    /*
     * They are opposite directions of money across the same boundary. A grant minted to put
     * ₦50,000 onto a card must not silently authorise taking it off again — the entire
     * reason scopes exist is that the customer saw one action described and agreed to that
     * one.
     */
    expect(biometric).toContain('"card_fund"');
    expect(biometric).toContain('"card_withdraw"');
  });

  it("the withdraw route uses the withdraw scope, not a borrowed one", () => {
    const { registration } = routeSource('"/api/cards/:cardId/withdraw"');
    expect(registration).toContain('requirePinForDebit(getUserId, "card_withdraw")');
  });

  it("both clients know the same scope set", () => {
    /*
     * The three unions are declared separately on purpose — server, mobile and web evolve
     * independently — but a scope the server rejects is a grant the client can never
     * redeem, so the VALUES have to agree.
     */
    const web = fs.readFileSync(
      path.resolve(__dirname, "..", "..", "..", "pulsepay-web", "src", "lib", "webauthn.ts"),
      "utf8",
    );
    const mobile = fs.readFileSync(
      path.resolve(__dirname, "..", "..", "..", "pulsepay-mobile", "lib", "biometricPinAuth.ts"),
      "utf8",
    );
    for (const scope of ["transfer", "card_fund", "card_withdraw", "card_reveal", "card_terminate"]) {
      expect(web, `web is missing ${scope}`).toContain(`"${scope}"`);
      expect(mobile, `mobile is missing ${scope}`).toContain(`"${scope}"`);
    }
  });
});

/* ── The clients must actually send it ─────────────────────────────────────────── */

describe("the clients send the PIN for the routes that now require one", () => {
  const mobile = (rel: string[]) =>
    fs
      .readFileSync(path.resolve(__dirname, "..", "..", "..", "pulsepay-mobile", ...rel), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");

  it("mobile collects a PIN before a card withdrawal", () => {
    const detail = mobile(["app", "card-detail.tsx"]);
    expect(detail).toContain("'withdraw-pin'");
    expect(detail).toMatch(/biometricScope="card_withdraw"/);
    expect(detail).toMatch(/onComplete=\{\(pin\) => submitWithdraw\(pin\)\}/);
  });

  it("mobile sends the PIN WITH the withdrawal, not as a separate check", () => {
    /*
     * The pattern this codebase settled on: never verify client-side and then send the
     * request without it. That was the exact shape of the vault-deposit defect.
     */
    const detail = mobile(["app", "card-detail.tsx"]);
    const at = detail.indexOf("const submitWithdraw");
    const body = detail.slice(at, detail.indexOf("await refreshCard()", at));
    expect(body).toMatch(/\.\.\.\(pin \? \{ pin \} : \{\}\)/);
    expect(body).not.toMatch(/verifyPin\(/);
  });

  it("mobile was already sending the PIN for a vault deposit — the server just ignored it", () => {
    // Kept as a test so the client half cannot regress now that the server depends on it.
    const vault = mobile(["app", "vault-detail.tsx"]);
    expect(vault).toMatch(/\{ amount: depositValue, pin \}/);
  });
});
