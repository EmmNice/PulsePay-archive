import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isExpired, tokenFingerprint } from "../wallet/fundingCardPolicy";

describe("isExpired", () => {
  const at = (iso: string) => new Date(iso);

  it("treats a card as valid through the END of its expiry month", () => {
    expect(isExpired("06", "2026", at("2026-06-01T00:00:00Z"))).toBe(false);
    expect(isExpired("06", "2026", at("2026-06-30T23:59:59Z"))).toBe(false);
    expect(isExpired("06", "2026", at("2026-07-01T00:00:00Z"))).toBe(true);
  });

  it("accepts both two- and four-digit years, which providers mix", () => {
    expect(isExpired("06", "26", at("2026-05-01T00:00:00Z"))).toBe(false);
    expect(isExpired("06", "26", at("2026-08-01T00:00:00Z"))).toBe(true);
    expect(isExpired("06", "2026", at("2026-08-01T00:00:00Z"))).toBe(true);
  });

  it("fails OPEN on an unparseable expiry, rather than hiding a working card", () => {
    expect(isExpired(null, null, at("2026-06-01T00:00:00Z"))).toBe(false);
    expect(isExpired("", "", at("2026-06-01T00:00:00Z"))).toBe(false);
    expect(isExpired("abc", "2026", at("2026-06-01T00:00:00Z"))).toBe(false);
    expect(isExpired("13", "2026", at("2026-06-01T00:00:00Z"))).toBe(false);
    expect(isExpired("00", "2026", at("2026-06-01T00:00:00Z"))).toBe(false);
    expect(isExpired("06", "not-a-year", at("2026-06-01T00:00:00Z"))).toBe(false);
    expect(isExpired("06", "1899", at("2026-06-01T00:00:00Z"))).toBe(false);
  });

  it("recognises a genuinely old card", () => {
    expect(isExpired("01", "2020", at("2026-06-01T00:00:00Z"))).toBe(true);
  });

  it("handles a December expiry without rolling into the wrong year", () => {
    expect(isExpired("12", "2026", at("2026-12-31T23:59:59Z"))).toBe(false);
    expect(isExpired("12", "2026", at("2027-01-01T00:00:00Z"))).toBe(true);
  });
});

describe("tokenFingerprint", () => {
  it("is stable, so the same card dedupes to one row", () => {
    expect(tokenFingerprint("flw-tok-abc")).toBe(tokenFingerprint("flw-tok-abc"));
  });

  it("differs for different tokens", () => {
    expect(tokenFingerprint("flw-tok-abc")).not.toBe(tokenFingerprint("flw-tok-abd"));
  });

  it("does not contain the token, so a leaked index reveals nothing chargeable", () => {
    const digest = tokenFingerprint("flw-tok-abc");
    expect(digest).not.toContain("flw-tok-abc");
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
  });
});

const SRC = (p: string) => readFileSync(join(__dirname, "..", p), "utf8");
const stripComments = (s: string) =>
  s.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, "").replace(/^\s*\/\/.*$/gm, "");

describe("the token is read from wherever the provider puts it", () => {
  const flw = stripComments(SRC("flutterwave.ts"));

  it("reads all three shapes Flutterwave has used", () => {
    expect(flw).toMatch(/d\?\.card\?\.token/);
    expect(flw).toMatch(/d\?\.card\?\.authorization\?\.token/);
    expect(flw).toMatch(/d\?\.authorization\?\.token/);
  });

  it("treats a blank token as absent", () => {
    expect(flw).toMatch(/function firstNonEmpty/);
    expect(flw).toMatch(/cardToken:\s*\n?\s*firstNonEmpty/);
  });

  it("implements the tokenized charge against the documented endpoint", () => {
    expect(flw).toContain("/v3/tokenized-charges");
    expect(flw).toMatch(/export async function chargeSavedCard/);
  });
});

describe("the token never leaves the server and is never logged", () => {
  const store = stripComments(SRC("wallet/fundingCards.ts"));
  const routes = stripComments(SRC("routes/routes.ts"));

  it("the client-facing view type has no token field", () => {
    const view = SRC("wallet/fundingCards.ts").match(
      /export interface FundingCardView \{[\s\S]*?\n\}/,
    )?.[0];
    expect(view, "FundingCardView not found").toBeTruthy();
    expect(view!.toLowerCase()).not.toMatch(/token/);
  });

  it("stores the token encrypted, never in clear", () => {
    expect(store).toMatch(/encryptPii\(token\)/);
    expect(store).toMatch(/tokenEncrypted/);
  });

  it("dedupes on a digest, not on the token or its ciphertext", () => {
    expect(stripComments(SRC("wallet/fundingCardPolicy.ts"))).toMatch(/createHash\("sha256"\)/);
    expect(store).toMatch(/tokenFingerprint: digest/);
    expect(store).toMatch(/target: \[fundingCards\.userId, fundingCards\.tokenFingerprint\]/);
  });

  it("never interpolates a token value into a log line", () => {
    const logs = store.match(/console\.(?:log|warn|error)\([\s\S]*?\);/g) ?? [];
    expect(logs.length).toBeGreaterThan(0);
    for (const line of logs) {
      expect(line, `interpolates a token: ${line}`).not.toMatch(/\$\{[^}]*token/i);
      expect(line, `passes a token as an argument: ${line}`).not.toMatch(
        /,\s*(?:token|tokenEncrypted|digest)\b/,
      );
    }
  });

  it("the list route returns only the view, so it cannot leak a token by omission", () => {
    expect(routes).toMatch(/listFundingCards\(getUserId\(req\)\)/);
    expect(routes).toMatch(/res\.json\(\{ cards \}\)/);
  });
});

describe("charging a saved card is guarded like every other way money moves", () => {
  const routes = stripComments(SRC("routes/routes.ts"));
  const chargeRoute =
    routes.match(/"\/api\/wallet\/fund-card\/charge-saved"[\s\S]*?\n  \);/)?.[0] ?? "";

  it("the route exists and was found for these assertions", () => {
    expect(chargeRoute).not.toBe("");
  });

  it("carries the same KYC, compliance and fraud chain as hosted-link funding", () => {
    for (const guard of [
      "isAuthenticated",
      "checkSuspension",
      "enforceKycLimits",
      "enforceComplianceLimits",
      'enforceFraudControls("wallet.fundCard")',
    ]) {
      expect(chargeRoute, `missing ${guard}`).toContain(guard);
    }
  });

  it("credits the PROVIDER's amount, never the client's", () => {
    // The provider's figure, capped at what it settles to us (payment/cardSettlement.ts).
    expect(chargeRoute).toMatch(/const creditAmount = creditableCardAmount\(charge\)\.credit/);
    expect(chargeRoute).not.toMatch(/creditAmount = numAmount/);
  });

  it("goes through creditWallet with the marker and the balance cap (grant-aware)", () => {
    expect(chargeRoute).toMatch(/creditNoteTag\(/);
    expect(chargeRoute).toMatch(/balanceCapForWallet\(db, wallet\.id\)/);
    expect(chargeRoute).toMatch(/isDuplicateCreditMarker\(err\)/);
    expect(chargeRoute).toMatch(/CAP_EXCEEDED/);
  });

  it("enforces the same amount bounds as /initialize", () => {
    expect(chargeRoute).toMatch(/numAmount < 100/);
    expect(chargeRoute).toMatch(/numAmount > 1_000_000/);
  });

  it("retires a FAILED token but not a PENDING one", () => {
    expect(chargeRoute).toMatch(/charge\.status === "FAILED"[\s\S]*?deactivateFundingCard/);
    expect(chargeRoute).toMatch(/CHARGE_PENDING/);
  });
});

describe("saving happens after the credit, not before", () => {
  const routes = SRC("routes/routes.ts");

  it("the verify route files the card only once the wallet is credited", () => {
    const verifyAt = routes.indexOf('fund-card/verify"');
    const nextRoute = routes.indexOf("\n  app.", verifyAt + 1);
    const verifyBody = routes.slice(verifyAt, nextRoute > verifyAt ? nextRoute : verifyAt + 8000);
    expect(verifyBody).not.toBe("");
    const creditAt = verifyBody.indexOf("storage.creditWallet");
    const saveAt = verifyBody.indexOf("rememberFundingCard");
    expect(creditAt).toBeGreaterThan(-1);
    expect(saveAt).toBeGreaterThan(creditAt);
  });

  it("saving cannot throw, so it cannot fail a funding that already succeeded", () => {
    const src = stripComments(SRC("wallet/fundingCards.ts"));
    const start = src.indexOf("export async function rememberFundingCard");
    const end = src.indexOf("\nexport ", start + 1);
    const fn = start > -1 && end > start ? src.slice(start, end) : "";
    expect(fn).not.toBe("");
    expect(fn).toMatch(/catch \(err\) \{[\s\S]*?return \{ saved: false/);
    expect(fn).not.toMatch(/\bthrow\b/);
    const tryAt = fn.indexOf("try {");
    expect(tryAt).toBeGreaterThan(-1);
    expect(fn.indexOf("encryptPii(token)")).toBeGreaterThan(tryAt);
  });
});
