/**
 * Tap to pay: the manual "Add to Apple Pay / Google Pay" guidance, gated and USD-only.
 *
 * The issuer confirmed the shape this has to take: USD Visa/Mastercard are network-tokenised for
 * both wallets and NGN Verve is not, manual provisioning (typing the card into the wallet) works,
 * and there is NO in-app provisioning payload — so there is no one-tap "Add to Wallet" button to
 * build, only guidance. This pins that shape:
 *
 *   · eligibility is a server-derived fact (USD only), not decided in each client;
 *   · whether the guidance SHOWS is a separate operational control, off by default until a real
 *     card is confirmed to tokenise on a handset;
 *   · the guidance is manual, and the verification code arrives by email (the issuer's fallback,
 *     because PulsePay does not forward the contactless-activation OTP).
 *
 * Source assertions, because the behaviour is which branch renders and what copy it shows, and
 * because none of it can be exercised end-to-end without a handset and a live provider.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const API_SRC = join(import.meta.dirname, "..");
const MOBILE = join(API_SRC, "../../pulsepay-mobile");
const WEB = join(API_SRC, "../../pulsepay-web/src");

const read = (p: string) => readFileSync(p, "utf8");
/** Line-anchored comment strip — an unanchored sweep desyncs on a `*​/`-like sequence in code. */
const codeOnly = (s: string): string =>
  s.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, " ").replace(/^[ \t]*\/\/.*$/gm, " ");

const CONTROLS = codeOnly(read(join(API_SRC, "controls.ts")));
const ROUTES = codeOnly(read(join(API_SRC, "routes/routes.ts")));
const CARD_DETAIL = codeOnly(read(join(MOBILE, "app/card-detail.tsx")));
const VIRTUAL_CARDS = codeOnly(read(join(WEB, "pages/VirtualCards.tsx")));

// ── The control, off by default ──────────────────────────────────────────────

describe("wallet provisioning is a control, and it is off by default", () => {
  it("declares the control key", () => {
    expect(CONTROLS).toMatch(/wallet_provisioning_enabled:\s*boolean/);
  });

  it("defaults it to false — nothing shows until a real card is confirmed to tokenise", () => {
    expect(CONTROLS).toMatch(/wallet_provisioning_enabled:\s*false/);
  });
});

// ── Eligibility is server-derived and USD-only ────────────────────────────────

describe("the server decides which cards are tap-eligible", () => {
  it("toSafeCard marks USD cards, and only USD cards, as tapToPayEligible", () => {
    const at = ROUTES.indexOf("function toSafeCard");
    const body = ROUTES.slice(at, ROUTES.indexOf("\n  }", at));
    expect(body).toContain('tapToPayEligible: card.currency === "USD"');
  });

  it("exposes the operational flag through a dedicated read that fails closed", () => {
    const at = ROUTES.indexOf('app.get("/api/cards/wallet-provisioning"');
    expect(at, "wallet-provisioning route not found").toBeGreaterThan(-1);
    const body = ROUTES.slice(at, ROUTES.indexOf("\n  });", at));
    expect(body).toContain('getControlBool("wallet_provisioning_enabled")');
    // Fail closed: an error reading the flag shows no guidance rather than a half-built feature.
    expect(body).toContain("enabled: false");
  });
});

// ── Mobile: the guided flow, gated and honest ─────────────────────────────────

describe("the mobile card screen shows manual guidance, gated by both halves", () => {
  it("gates on eligibility AND the control together", () => {
    expect(CARD_DETAIL).toContain("card?.tapToPayEligible && walletProvisioningQ.data?.enabled === true");
    expect(CARD_DETAIL).toContain("/api/cards/wallet-provisioning");
    // The section itself is behind the combined gate.
    expect(CARD_DETAIL).toContain("{walletProvisioningOn && (");
  });

  it("names the right wallet per platform", () => {
    expect(CARD_DETAIL).toMatch(/Platform\.OS === 'ios' \? 'Apple Wallet' : 'Google Wallet'/);
    expect(CARD_DETAIL).toMatch(/Platform\.OS === 'ios' \? 'Apple Pay' : 'Google Pay'/);
  });

  it("guides manual entry and reuses the PIN-gated reveal, not a one-tap button", () => {
    // It points at the existing reveal rather than claiming an in-app provisioning button.
    expect(CARD_DETAIL).toMatch(/Tap View Card Details above/);
    expect(CARD_DETAIL).not.toMatch(/openAuthSession|PKAddPaymentPass|push provision/i);
  });

  it("tells the customer the verification code comes by email (the issuer fallback)", () => {
    expect(CARD_DETAIL).toMatch(/enter the code sent to your registered email/);
  });
});

// ── Web: a pointer to the app, never a button that cannot work there ──────────

describe("the web card page points to the app instead of a dead button", () => {
  it("shows the note only for an eligible card with the control on", () => {
    expect(VIRTUAL_CARDS).toContain("card.tapToPayEligible && walletProvisioning?.enabled === true");
    expect(VIRTUAL_CARDS).toContain('queryKey: ["/api/cards/wallet-provisioning"]');
  });

  it("directs the customer to the phone app rather than offering to add the card here", () => {
    const at = VIRTUAL_CARDS.indexOf("card-tap-to-pay-note");
    expect(at, "tap-to-pay note not found").toBeGreaterThan(-1);
    const around = VIRTUAL_CARDS.slice(at, at + 400);
    expect(around).toMatch(/open the PulsePay app on your phone/i);
    expect(around).toMatch(/Apple Pay or Google Pay/);
  });
});
