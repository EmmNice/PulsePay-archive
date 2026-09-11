/**
 * The client must not silently discard the server's explanation of a refusal.
 *
 * ## The coupling being tested
 *
 * `toUserMessage` is a classifier, not a formatter. A server message passes through
 * verbatim only if it is under 180 characters and matches none of the twelve
 * `INTERNAL_MARKERS`; otherwise it is replaced by a generic context fallback. That is
 * exactly right for a leaked Postgres error, and exactly wrong for the new restriction
 * messages, which are the only place a customer learns:
 *
 *   • how many hours a PIN restriction has left,
 *   • which credential change caused a 12-hour transfer hold,
 *   • how much of their hourly allowance remains.
 *
 * None of that exists on the client. If the classifier eats one of these, the customer
 * gets "We could not complete that just now" and has no way to find out why — and
 * nothing fails, which is what makes it worth a test.
 *
 * The messages below are copied from the server. One of them was 185 characters when
 * first written and would have been swallowed; it was shortened because of this test.
 *
 * ## Why not just mock the server
 *
 * Because the failure mode is a length or a word, not an interface. A test that asserts
 * "the message we made up passes through" proves nothing about the message the server
 * actually sends.
 */
import { describe, it, expect } from "vitest";

import { DYNAMIC_MESSAGE_CODES, toUserMessage } from "../lib/errors";
import { ApiError } from "../lib/queryClient";

/**
 * Verbatim copies of what the API returns, with the longest plausible substitutions.
 *
 * `hours` is rendered as a two-digit number and the reason with the longest label,
 * because the message only exceeds the limit at its longest.
 */
const SERVER_MESSAGES: Record<string, string> = {
  // limits.ts — evaluateSpend, TRANSFERS_RESTRICTED
  TRANSFERS_RESTRICTED:
    "For your security, money-out transactions are paused for 24 more hours after too many incorrect PIN attempts. You can still sign in, check your balance and view your history.",
  // transferHold.ts — evaluateTransferHold, longest reason
  TRANSFER_HOLD_ACTIVE:
    "For your security, transfers are paused for 12 more hours because your phone number was changed. You can still receive money, pay bills and buy airtime.",
  // limits.ts — velocity
  VELOCITY_HOURLY_COUNT_EXCEEDED:
    "You have made 25 payments in the last hour, which is the most we allow. Please try again a little later.",
  VELOCITY_HOURLY_AMOUNT_EXCEEDED:
    "You can move up to ₦1,000,000 per hour. You have ₦999,500 left in this hour.",
  VELOCITY_DAILY_COUNT_EXCEEDED:
    "You have reached the maximum of 100 payments in 24 hours. Please try again tomorrow.",
  // loginAttempts.ts — failedPasswordMessage
  INVALID_CREDENTIALS: "Invalid password. 1 attempt remaining before your account is locked for 24 hours.",

  /*
   * ── The card-withdrawal codes ──────────────────────────────────────────────
   *
   * These six were on mobile's DYNAMIC_MESSAGE_CODES and missing from web's, even though web
   * has the same Withdraw screen and the server returns them to whichever client asked. The
   * list does nothing at runtime — its stated job is to tell the next person which codes must
   * NOT be given static copy — so an incomplete list on web meant the next person adding
   * `CARD_FROZEN` to web's CODE_MESSAGES would have silently replaced the server's specific
   * sentence with a generic one, and nothing would have objected.
   *
   * Verbatim from the server, with the longest substitution where the message interpolates.
   */
  /*
   * cards/obligations.ts — enforceRecoveryRestriction, carries the naira still owed.
   *
   * Fixtured with an implausibly LARGE amount on purpose. The previous wording reached 181
   * characters at ₦125,000,000.00 and was therefore thrown away by `toUserMessage`, replacing
   * the one message that explains a payment block with a generic fallback. The server wording
   * was shortened; this fixture is what keeps it short.
   */
  RECOVERY_RESTRICTED:
    "A reversed card withdrawal of ₦125,000,000.00 is being recovered from your account. Outgoing payments are paused until it settles. Add funds and it settles automatically.",
  // cards/withdrawal.ts — carries which currency the card is actually held in
  CURRENCY_MISMATCH: "This card is held in USD. Send amountUsd rather than amountNgn.",
  // cards/withdrawal.ts — the one-pending-per-card rule
  WITHDRAWAL_ALREADY_PENDING:
    "A withdrawal from this card is still being confirmed. Wait for it to complete before starting another.",
  // cards/withdrawal.ts — ISSUER_INDETERMINATE, surfaced as WITHDRAWAL_UNDER_REVIEW by routes.ts
  /*
   * Synced to `cards/withdrawal.ts:476`, which says "yet" rather than "with the card issuer".
   * The fixture had drifted from the server it exists to mirror, so it was asserting the length
   * of a sentence no customer could receive — and it preserved, in the one file whose job is to
   * pin customer copy, the third-party phrasing the server had already dropped.
   */
  WITHDRAWAL_UNDER_REVIEW:
    "We could not confirm this withdrawal yet. It is under review and your balance will be corrected automatically — please do not retry.",
  // cards/withdrawal.ts — the conversion fee would consume the proceeds
  PROCEEDS_TOO_SMALL: "This amount is too small to withdraw — the conversion fee would consume it.",
  // cards/withdrawal.ts — the longer of the two branches
  CARD_FROZEN: "This card is frozen. Unfreeze it before withdrawing.",
  // routes.ts — requireNoLockout
  ACCOUNT_LOCKED_ROUTE:
    "Too many incorrect PIN attempts. Money-out transactions are paused for 24 more hours. You can still sign in, check your balance and view your transaction history.",
  // pinGate.ts — the locking attempt
  ACCOUNT_LOCKED_GATE:
    "Too many incorrect PIN attempts. Money-out transactions are paused for 24 hours. You can still sign in, check your balance and view your transaction history.",
  // security.ts — requireRecentActivity
  STEP_UP_REQUIRED_MSG: "For your security, confirm your PIN to continue after being away.",
};

describe("server restriction messages survive classification", () => {
  for (const code of DYNAMIC_MESSAGE_CODES) {
    it(`passes ${code} through verbatim`, () => {
      const message = SERVER_MESSAGES[code];
      expect(message, `no fixture for ${code}`).toBeTruthy();
      const error = new ApiError(message, code, 403, undefined, { code, message });
      // The whole point: what the customer reads is what the server said.
      expect(toUserMessage(error, "transfer")).toBe(message);
    });
  }

  it("keeps every message clear of the 180-character replacement threshold", () => {
    /*
     * A margin, not just the limit. These strings interpolate hours and amounts, so a
     * message that sits at 179 today is one wording tweak from being silently replaced.
     */
    for (const [name, message] of Object.entries(SERVER_MESSAGES)) {
      expect(message.length, `${name} is ${message.length} chars — the classifier replaces anything over 180`).
        toBeLessThanOrEqual(178);
    }
  });

  it("keeps them clear of the internal-error markers", () => {
    // `\b(undefined|null|NaN)\b` is the easy one to trip: a message that ever rendered
    // "paused until null" would be replaced.
    for (const [name, message] of Object.entries(SERVER_MESSAGES)) {
      expect(message, `${name} must not contain undefined/null/NaN`).not.toMatch(/\b(undefined|null|NaN)\b/);
      expect(message, `${name} must not look like a stack or SQL`).not.toMatch(/\bat \w+ \(|SELECT |INSERT /);
    }
  });
});

describe("the codes that DO get static copy", () => {
  it("rewords ACCOUNT_LOCKED away from 'your account is locked'", () => {
    /*
     * The restriction has never affected sign-in. The old copy said the account was
     * locked and to contact support to unlock it — both wrong, and between them they
     * generated support tickets for something that resolves on its own.
     */
    const message = toUserMessage(new ApiError("whatever the server said", "ACCOUNT_LOCKED"), "transfer");
    expect(message).toMatch(/money-out/i);
    expect(message).toMatch(/still sign in/i);
    expect(message).not.toMatch(/contact support/i);
  });

  it("explains STEP_UP_REQUIRED as a PIN prompt rather than a failure", () => {
    const message = toUserMessage(new ApiError("", "STEP_UP_REQUIRED"), "transfer");
    expect(message).toMatch(/confirm your PIN/i);
  });

  it("still replaces a genuinely internal message", () => {
    // Regression guard on the classifier itself: the pass-through above must not have
    // been achieved by weakening it.
    const leaked = new ApiError('verifyBvn failed: {"code":"ECONNREFUSED"}', "SOMETHING_ELSE");
    expect(toUserMessage(leaked, "transfer")).not.toContain("ECONNREFUSED");
  });
});

describe("the transfer error handler covers every refusal the server can send", () => {
  const source = (() => {
    const { readFileSync } = require("node:fs") as typeof import("node:fs");
    const { join } = require("node:path") as typeof import("node:path");
    return readFileSync(join(__dirname, "..", "pages", "Transfer.tsx"), "utf8");
  })();

  it("handles the restriction codes", () => {
    expect(source).toContain('e.code === "TRANSFERS_RESTRICTED"');
    expect(source).toContain('e.code === "TRANSFER_HOLD_ACTIVE"');
    // Prefix test, because the ladder is otherwise strict equality and there are three
    // velocity codes.
    expect(source).toContain('e.code?.startsWith("VELOCITY_")');
  });

  it("returns the customer to the PIN step on STEP_UP_REQUIRED", () => {
    // Reporting it as a failure would leave them stuck: re-entering the PIN is exactly
    // what the server asked for.
    const stepUp = source.slice(source.indexOf('e.code === "STEP_UP_REQUIRED"'));
    expect(stepUp.slice(0, 400)).toContain('setStep("pin")');
  });

  it("declares the handler once rather than twice", () => {
    /*
     * The two mutations had byte-identical ladders, so every code had to be added in
     * both places. That is how the internal and external flows would start disagreeing
     * about what a refusal means.
     */
    expect((source.match(/onError: handleTransferError/g) ?? []).length).toBe(2);
    expect((source.match(/const handleTransferError = useCallback/g) ?? []).length).toBe(1);
  });

  it("warns before the customer fills in a transfer, not only after", () => {
    expect(source).toContain("banner-transfer-restricted");
    expect(source).toContain("transfersRestrictedUntil");
    expect(source).toContain("transferHold");
  });
});

describe("the login screen surfaces the lockout regime", () => {
  const source = (() => {
    const { readFileSync } = require("node:fs") as typeof import("node:fs");
    const { join } = require("node:path") as typeof import("node:path");
    return readFileSync(join(__dirname, "..", "pages", "Login.tsx"), "utf8");
  })();

  it("shows remaining attempts from the server", () => {
    expect(source).toContain("attemptsRemaining");
    expect(source).toContain("text-login-attempts-remaining");
  });

  it("warns explicitly on the final attempt", () => {
    expect(source).toContain("1 attempt remaining before sign-in is locked for 24 hours.");
  });

  it("no longer tells every locked customer to email support", () => {
    /*
     * The old banner offered support as the only route for every case, including the
     * common one where the block lifts on its own.
     *
     * There were three branches; there are now two. The `facial_verification`
     * branch is gone from the LOCK banner because the server stopped distinguishing
     * it there: only a real account can owe a face check, so a lockout response
     * that said "facial_verification" confirmed the address was registered, and
     * five failed requests classified any address. A customer who additionally
     * owes a face check is told so by the separate FACIAL_VERIFICATION_REQUIRED
     * response, which the server sends only after a correct password — see the
     * test below, which still covers that path.
     */
    expect(source).toContain('loginBlock.recovery === "password_reset"');
    expect(source).toContain('loginBlock.recovery === "support"');
    expect(source).not.toContain('loginBlock.recovery === "facial_verification"');
  });

  it("does not read fields the server only sends for real accounts", () => {
    /*
     * `lockedUntil` and `requiresFacialVerification` were removed from the lockout
     * response because neither can exist for an address with no account behind it.
     * The banner reads `retryAfterSeconds`, which is sent identically either way.
     *
     * Comments are stripped before the absence checks: the removal is documented
     * in place, and that documentation necessarily names the fields it removed, so
     * a bare `not.toContain` would match the explanation rather than any code.
     */
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
    expect(code).toContain("retryAfterSeconds");
    expect(code).not.toContain("data.lockedUntil");
    expect(code).not.toContain("data.requiresFacialVerification");
  });

  it("routes FACIAL_VERIFICATION_REQUIRED to a capture screen, not an error toast", () => {
    expect(source).toContain('code === "FACIAL_VERIFICATION_REQUIRED"');
    expect(source).toContain("setFacialUnlock");
    expect(source).toContain("<SelfieCapture");
  });

  it("always leaves an escape route off the face screen", () => {
    // A verification screen with no exit is a customer locked out of their own money —
    // and the camera or the provider can fail for reasons that are not their fault.
    expect(source).toContain("link-facial-reset-password");
    expect(source).toContain("button-facial-back");
  });

  it("does not sign the customer in on a passed face check", () => {
    /*
     * A pass clears the gate; the password is still required. Anything else would make
     * the face check a single factor that replaces the password rather than adding to it.
     */
    const success = source.slice(source.indexOf("facialUnlockMutation"), source.indexOf("onError", source.indexOf("facialUnlockMutation")));
    expect(success).not.toContain('navigate("/")');
    expect(success).toContain("Enter your password to finish signing in.");
  });
});
