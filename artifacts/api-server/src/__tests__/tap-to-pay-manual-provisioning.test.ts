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

  it("is on by default — the issuer confirmed USD tokenisation — and stays a switch", () => {
    expect(CONTROLS).toMatch(/wallet_provisioning_enabled:\s*true/);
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
    expect(CARD_DETAIL).toContain("walletProvisioningOn = tapToPayEligible && walletProvisioningQ.data?.enabled === true");
    expect(CARD_DETAIL).toContain("/api/cards/wallet-provisioning");
    // The section itself is behind the combined gate.
    expect(CARD_DETAIL).toContain("{walletProvisioningOn && (");
  });

  it("derives eligibility from the card's own currency, not only the server field", () => {
    /*
     * Keying only on the server's `tapToPayEligible` meant an app holding a `/api/cards` response
     * cached from before that field shipped never showed the section. The currency is on every card
     * object, so the fallback cannot be defeated by a stale cache or an older bundle.
     */
    expect(CARD_DETAIL).toContain("isUsd || card?.tapToPayEligible === true");
  });

  it("names the right wallet per platform", () => {
    expect(CARD_DETAIL).toMatch(/Platform\.OS === 'ios' \? 'Apple Wallet' : 'Google Wallet'/);
    expect(CARD_DETAIL).toMatch(/Platform\.OS === 'ios' \? 'Apple Pay' : 'Google Pay'/);
  });

  it("guides manual entry and reuses the PIN-gated reveal, not a one-tap button", () => {
    // It points at the existing reveal rather than claiming an in-app provisioning button.
    expect(CARD_DETAIL).toMatch(/View Card Details.*above to copy/);
    expect(CARD_DETAIL).not.toMatch(/openAuthSession|PKAddPaymentPass|push provision/i);
  });

  it("tells the customer the verification code arrives by SMS or email", () => {
    expect(CARD_DETAIL).toMatch(/the verification code we send you by SMS or email/);
  });
});

// ── The activation code is delivered to the owner, transiently and white-label ─

describe("the card activation code is delivered to its owner, never stored", () => {
  const WEBHOOK = codeOnly(read(join(API_SRC, "webhooks/swervWebhook.ts")));
  const EMAIL = read(join(API_SRC, "email.ts"));
  const SMS = read(join(API_SRC, "sms.ts"));

  it("forwards the code to the owner by email and SMS on the activation event", () => {
    const at = WEBHOOK.indexOf('case "card.contactless.activation"');
    expect(at, "activation case not found").toBeGreaterThan(-1);
    const branch = WEBHOOK.slice(at, at + 1400);
    // It DELIVERS now, rather than acknowledging and dropping the code.
    expect(branch).toContain("deliverCardActivationCode(customerId, code)");
  });

  it("resolves the owner from the issuer customer id, not the payload email", () => {
    // Sending to the contact WE hold stops a spoofed payload email redirecting a live code.
    const at = WEBHOOK.indexOf("async function deliverCardActivationCode");
    expect(at, "delivery helper not found").toBeGreaterThan(-1);
    const fn = WEBHOOK.slice(at, WEBHOOK.indexOf("\n}", at));
    expect(fn).toContain("findUserByProviderCustomerId(PROVIDER, customerId)");
    expect(fn).toContain("cardWalletActivationEmailHtml");
    expect(fn).toContain("smsCardActivation(code)");
  });

  it("puts NO code in the durable in-app row, only a nudge", () => {
    const at = WEBHOOK.indexOf("async function deliverCardActivationCode");
    const fn = WEBHOOK.slice(at, WEBHOOK.indexOf("\n}", at));
    const notifyAt = fn.indexOf("notifyUser({");
    const notifyBlock = fn.slice(notifyAt, fn.indexOf("});", notifyAt));
    // The notification body/title must not interpolate the code.
    expect(notifyBlock).not.toContain("${code}");
    expect(notifyBlock).not.toContain("code}");
  });

  it("never logs the code", () => {
    const at = WEBHOOK.indexOf('case "card.contactless.activation"');
    const branch = WEBHOOK.slice(at, at + 1400);
    // No console line interpolates the code.
    expect(branch).not.toMatch(/console\.[a-z]+\([^)]*\$\{?code/);
  });

  it("the courier templates exist and are white-label (name the wallet, not a vendor)", () => {
    expect(EMAIL).toContain("export function cardWalletActivationEmailHtml");
    expect(SMS).toContain("export function smsCardActivation");
    // Customer copy names Apple Pay / Google Pay, never the issuer or the SMS courier.
    const emailAt = EMAIL.indexOf("export function cardWalletActivationEmailHtml");
    const emailFn = EMAIL.slice(emailAt, EMAIL.indexOf("\n}", emailAt));
    expect(emailFn).toMatch(/Apple Pay or Google Pay/);
    expect(emailFn.toLowerCase()).not.toContain("swerv");
    expect(emailFn.toLowerCase()).not.toContain("termii");
    const smsAt = SMS.indexOf("export function smsCardActivation");
    const smsFn = SMS.slice(smsAt, SMS.indexOf("\n}", smsAt));
    expect(smsFn.toLowerCase()).not.toContain("swerv");
    expect(smsFn.toLowerCase()).not.toContain("termii");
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
