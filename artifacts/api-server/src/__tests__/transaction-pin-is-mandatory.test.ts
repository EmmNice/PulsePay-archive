import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const ROUTES = fs.readFileSync(path.resolve(__dirname, "..", "routes", "routes.ts"), "utf8");

function routeSource(pathExpr: string): { registration: string; handler: string } {
  const at = ROUTES.search(
    new RegExp(`app\\.(post|get|put|patch|delete)\\(\\s*${pathExpr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
  );
  expect(at, `no route registration found for ${pathExpr}`).toBeGreaterThan(-1);
  const lineEnd = ROUTES.indexOf("\n", at);

  const next = ROUTES.slice(lineEnd).search(/\n\s*app\.(post|get|put|patch|delete)\(/);
  const handlerEnd = next === -1 ? ROUTES.length : lineEnd + next;

  return {
    registration: ROUTES.slice(ROUTES.lastIndexOf("\n", at) + 1, lineEnd),
    handler: ROUTES.slice(lineEnd, handlerEnd)
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, ""),
  };
}

function isPinGated(pathExpr: string): boolean {
  const { registration, handler } = routeSource(pathExpr);
  return /requirePinForDebit\(/.test(registration) || /checkPinForDebit\(/.test(handler);
}

const MOVES_MONEY: Array<[string, string]> = [
  ["api.transactions.airtime.path", "airtime top-up"],
  ["api.transactions.data.path", "data bundle"],
  ["api.transactions.electricity.path", "electricity"],
  ["api.transactions.cable.path", "cable TV"],

  ['"/api/transfers/internal"', "PulsePay-to-PulsePay transfer"],
  ['"/api/transfers/external"', "bank transfer"],

  ['"/api/cards/create"', "charging an issuance fee and starting a recurring charge"],
  ['"/api/cards/:cardId/fund"', "moving wallet money onto a card"],
  ['"/api/cards/:cardId/withdraw"', "draining a card back to the wallet"],
  ['"/api/cards/:cardId/reveal"', "handing out a spendable PAN and CVV"],
  ['"/api/cards/:cardId"', "terminating a card"],
  ['"/api/cards/:cardId/pin/set"', "setting the PIN a terminal will accept"],

  ['"/api/vault/:id/deposit"', "locking money into a savings vault"],
  ['"/api/vault/:id/withdraw"', "taking money out of a savings vault"],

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
    expect(MOVES_MONEY.length).toBeGreaterThanOrEqual(14);
  });
});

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
    expect(isPinGated(pathExpr), `${pathExpr} is listed as exempt but is now gated`).toBe(false);
  });

  it("is not a dumping ground", () => {
    expect(EXEMPT.length).toBeLessThan(MOVES_MONEY.length);
  });
});

describe("the app lock and the transaction PIN are independent", () => {
  const pinGate = fs.readFileSync(path.resolve(__dirname, "..", "pinGate.ts"), "utf8");

  it("the PIN gate knows nothing about the app lock", () => {
    for (const term of ["appLock", "lockMode", "backgroundedAt", "lockPolicy"]) {
      expect(pinGate, `pinGate.ts must not consult ${term}`).not.toContain(term);
    }
  });

  it("accepts a PIN, a biometric grant or a passkey grant — and nothing else", () => {
    expect(pinGate).toContain("biometricAuthorized");
    expect(pinGate).toContain("webauthnAuthorized");
  });

  it("stamps the step-up clock only where a PIN was actually verified", () => {
    expect(pinGate).toMatch(/stepUpVerifiedAt = Date\.now\(\)/);
  });
});

describe("a grant authorises the action the customer saw, and no other", () => {
  const biometric = fs.readFileSync(path.resolve(__dirname, "..", "biometricPin.ts"), "utf8");

  it("funding a card and draining one are different scopes", () => {
    expect(biometric).toContain('"card_fund"');
    expect(biometric).toContain('"card_withdraw"');
  });

  it("the withdraw route uses the withdraw scope, not a borrowed one", () => {
    const { registration } = routeSource('"/api/cards/:cardId/withdraw"');
    expect(registration).toContain('requirePinForDebit(getUserId, "card_withdraw")');
  });

  it("both clients know the same scope set", () => {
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
    const detail = mobile(["app", "card-detail.tsx"]);
    const at = detail.indexOf("const submitWithdraw");
    const body = detail.slice(at, detail.indexOf("await refreshCard()", at));
    expect(body).toMatch(/\.\.\.\(pin \? \{ pin \} : \{\}\)/);
    expect(body).not.toMatch(/verifyPin\(/);
  });

  it("mobile was already sending the PIN for a vault deposit — the server just ignored it", () => {
    const vault = mobile(["app", "vault-detail.tsx"]);
    expect(vault).toMatch(/\{ amount: depositValue, pin \}/);
  });
});
