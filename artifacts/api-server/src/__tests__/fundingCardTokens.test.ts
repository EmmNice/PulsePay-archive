/**
 * Saved funding cards — the parts that must be right before money can move.
 *
 * The token this feature stores is a bearer credential: anyone holding it can debit the
 * customer without the card. Three properties are load-bearing and each has a failure mode
 * that is invisible in normal use:
 *
 *   1. The token is READ from the provider payload wherever Flutterwave happens to put it,
 *      and a missing one degrades to "no saved card" rather than to an empty credential.
 *   2. Expiry is judged correctly, because a card treated as valid past its date costs a
 *      provider call and a decline the customer sees.
 *   3. Nothing that describes a card to a client carries the token.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
// From the POLICY module, deliberately: importing it via the store would pull in db.ts,
// which throws without DATABASE_URL and would make these pure rules untestable.
import { isExpired, tokenFingerprint } from "../wallet/fundingCardPolicy";

describe("isExpired", () => {
  const at = (iso: string) => new Date(iso);

  it("treats a card as valid through the END of its expiry month", () => {
    /*
     * The off-by-one that matters. A card marked 06/2026 is good until 30 June, not until
     * 1 June — treating the first of the month as expired would retire a working card three
     * weeks early, silently, and the customer would only see it vanish from the picker.
     */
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
    /*
     * Deliberate direction. If we cannot read the expiry, the provider refusing the charge
     * is a reliable signal and our parsing is not — so an unreadable date must not be
     * grounds for removing a card the customer may still be using. The cost of being wrong
     * this way is one declined charge; the other way it is a card that disappears for no
     * reason the customer can see.
     */
    expect(isExpired(null, null, at("2026-06-01T00:00:00Z"))).toBe(false);
    expect(isExpired("", "", at("2026-06-01T00:00:00Z"))).toBe(false);
    expect(isExpired("abc", "2026", at("2026-06-01T00:00:00Z"))).toBe(false);
    expect(isExpired("13", "2026", at("2026-06-01T00:00:00Z"))).toBe(false);
    expect(isExpired("00", "2026", at("2026-06-01T00:00:00Z"))).toBe(false);
    expect(isExpired("06", "not-a-year", at("2026-06-01T00:00:00Z"))).toBe(false);
    // A year outside any plausible card range is also "cannot tell", not "expired".
    expect(isExpired("06", "1899", at("2026-06-01T00:00:00Z"))).toBe(false);
  });

  it("recognises a genuinely old card", () => {
    expect(isExpired("01", "2020", at("2026-06-01T00:00:00Z"))).toBe(true);
  });

  it("handles a December expiry without rolling into the wrong year", () => {
    // The month arithmetic wraps here — Date.UTC(y, 12, 1) is January of y+1.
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

/*
 * Source-level guards. There are no integration tests against a live Flutterwave, and the
 * properties below are exactly the ones that types cannot express: "this credential is
 * never returned" and "this credential is never logged" are statements about the shape of
 * the code, not about its types.
 */
const SRC = (p: string) => readFileSync(join(__dirname, "..", p), "utf8");
const stripComments = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

describe("the token is read from wherever the provider puts it", () => {
  const flw = stripComments(SRC("flutterwave.ts"));

  it("reads all three shapes Flutterwave has used", () => {
    // verify → card.token; some charge responses → card.authorization.token or
    // a top-level authorization.token.
    expect(flw).toMatch(/d\?\.card\?\.token/);
    expect(flw).toMatch(/d\?\.card\?\.authorization\?\.token/);
    expect(flw).toMatch(/d\?\.authorization\?\.token/);
  });

  it("treats a blank token as absent", () => {
    /*
     * A chain of `??` would accept `""` and store an empty credential, producing a saved
     * card in the picker that can never be charged — and one the customer would tap
     * repeatedly. `firstNonEmpty` trims and rejects.
     */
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
    // The column written is the encrypted one.
    expect(store).toMatch(/tokenEncrypted/);
  });

  it("dedupes on a digest, not on the token or its ciphertext", () => {
    /*
     * A unique index over an AES-GCM column can never collide — random IV — so it would
     * silently permit unlimited duplicate rows for one card. The digest lives in the policy
     * module; the store must use it for the conflict target.
     */
    expect(stripComments(SRC("wallet/fundingCardPolicy.ts"))).toMatch(/createHash\("sha256"\)/);
    expect(store).toMatch(/tokenFingerprint: digest/);
    expect(store).toMatch(/target: \[fundingCards\.userId, fundingCards\.tokenFingerprint\]/);
  });

  it("never interpolates a token value into a log line", () => {
    /*
     * The word "token" in a human-readable message is fine — what must never happen is the
     * VALUE being interpolated. So this looks for the token variables inside a template
     * expression or as a concatenated argument, not for the word itself.
     */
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
    /*
     * A saved card is more convenient, which is not a reason for it to face weaker checks.
     * A convenience path with a shorter guard chain is the one an attacker uses.
     */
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
    expect(chargeRoute).toMatch(/const creditAmount = Number\(charge\.amount\)/);
    expect(chargeRoute).not.toMatch(/creditAmount = numAmount/);
  });

  it("goes through creditWallet with the marker and the balance cap (grant-aware)", () => {
    // The exactly-once discipline every other inbound path uses. The cap is now resolved by
    // `balanceCapForWallet`, which honours an Ultimate customer's uncapped balance where the
    // tier-only `balanceCapFor(kycTier)` did not.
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
    /*
     * A structurally refused card declines every time, so leaving it in the picker spends a
     * provider call per tap. But a PENDING charge may still settle and be credited by the
     * webhook — deactivating on pending would remove a card that is about to work.
     */
    expect(chargeRoute).toMatch(/charge\.status === "FAILED"[\s\S]*?deactivateFundingCard/);
    expect(chargeRoute).toMatch(/CHARGE_PENDING/);
  });
});

describe("saving happens after the credit, not before", () => {
  const routes = SRC("routes/routes.ts");

  it("the verify route files the card only once the wallet is credited", () => {
    /*
     * Order matters: saving first would leave a card in the picker for a funding that then
     * failed its cap check — a card the customer never successfully used.
     */
    const verifyBody =
      routes.match(/fund-card\/verify"[\s\S]*?Bank Statement Request/)?.[0] ?? "";
    expect(verifyBody).not.toBe("");
    const creditAt = verifyBody.indexOf("storage.creditWallet");
    const saveAt = verifyBody.indexOf("rememberFundingCard");
    expect(creditAt).toBeGreaterThan(-1);
    expect(saveAt).toBeGreaterThan(creditAt);
  });

  it("saving cannot throw, so it cannot fail a funding that already succeeded", () => {
    // Comments stripped: the docblock explains that `encryptPii` throws, and matching that
    // prose would fail a function whose whole point is that it catches exactly that.
    /*
     * Anchored to the NEXT top-level export, not to the first `\n}`. A non-greedy match to
     * a closing brace stops inside the function at the first nested block, which silently
     * excluded the catch this test exists to check — the assertion would have passed on a
     * function with no error handling at all.
     */
    const src = stripComments(SRC("wallet/fundingCards.ts"));
    const start = src.indexOf("export async function rememberFundingCard");
    const end = src.indexOf("\nexport ", start + 1);
    const fn = start > -1 && end > start ? src.slice(start, end) : "";
    expect(fn).not.toBe("");
    // A catch that returns rather than rethrows.
    expect(fn).toMatch(/catch \(err\) \{[\s\S]*?return \{ saved: false/);
    expect(fn).not.toMatch(/\bthrow\b/);
    /*
     * And the encryption is INSIDE the try. `encryptPii` fails closed when
     * KYC_ENCRYPTION_KEY is missing — correct for the PCI migration, fatal here if it
     * escaped, because it would turn a successful funding into a 500.
     */
    const tryAt = fn.indexOf("try {");
    expect(tryAt).toBeGreaterThan(-1);
    expect(fn.indexOf("encryptPii(token)")).toBeGreaterThan(tryAt);
  });
});
