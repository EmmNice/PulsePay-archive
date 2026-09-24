import { describe, it, expect } from "vitest";

import { DYNAMIC_MESSAGE_CODES, toUserMessage } from "../lib/errors";
import { ApiError } from "../lib/queryClient";

const SERVER_MESSAGES: Record<string, string> = {
  TRANSFERS_RESTRICTED:
    "For your security, money-out transactions are paused for 24 more hours after too many incorrect PIN attempts. You can still sign in, check your balance and view your history.",
  TRANSFER_HOLD_ACTIVE:
    "For your security, transfers are paused for 12 more hours because your phone number was changed. You can still receive money, pay bills and buy airtime.",
  VELOCITY_HOURLY_COUNT_EXCEEDED:
    "You have made 25 payments in the last hour, which is the most we allow. Please try again a little later.",
  VELOCITY_HOURLY_AMOUNT_EXCEEDED:
    "You can move up to ₦1,000,000 per hour. You have ₦999,500 left in this hour.",
  VELOCITY_DAILY_COUNT_EXCEEDED:
    "You have reached the maximum of 100 payments in 24 hours. Please try again tomorrow.",
  INVALID_CREDENTIALS: "Invalid password. 1 attempt remaining before your account is locked for 24 hours.",

  RECOVERY_RESTRICTED:
    "A reversed card withdrawal of ₦125,000,000.00 is being recovered from your account. Outgoing payments are paused until it settles. Add funds and it settles automatically.",
  CURRENCY_MISMATCH: "This card is held in USD. Send amountUsd rather than amountNgn.",
  WITHDRAWAL_ALREADY_PENDING:
    "A withdrawal from this card is still being confirmed. Wait for it to complete before starting another.",
  WITHDRAWAL_UNDER_REVIEW:
    "We could not confirm this withdrawal yet. It is under review and your balance will be corrected automatically — please do not retry.",
  PROCEEDS_TOO_SMALL: "This amount is too small to withdraw — the conversion fee would consume it.",
  CARD_FROZEN: "This card is frozen. Unfreeze it before withdrawing.",
  ACCOUNT_LOCKED_ROUTE:
    "Too many incorrect PIN attempts. Money-out transactions are paused for 24 more hours. You can still sign in, check your balance and view your transaction history.",
  ACCOUNT_LOCKED_GATE:
    "Too many incorrect PIN attempts. Money-out transactions are paused for 24 hours. You can still sign in, check your balance and view your transaction history.",
  STEP_UP_REQUIRED_MSG: "For your security, confirm your PIN to continue after being away.",
};

describe("server restriction messages survive classification", () => {
  for (const code of DYNAMIC_MESSAGE_CODES) {
    it(`passes ${code} through verbatim`, () => {
      const message = SERVER_MESSAGES[code];
      expect(message, `no fixture for ${code}`).toBeTruthy();
      const error = new ApiError(message, code, 403, undefined, { code, message });
      expect(toUserMessage(error, "transfer")).toBe(message);
    });
  }

  it("keeps every message clear of the 180-character replacement threshold", () => {
    for (const [name, message] of Object.entries(SERVER_MESSAGES)) {
      expect(message.length, `${name} is ${message.length} chars — the classifier replaces anything over 180`).
        toBeLessThanOrEqual(178);
    }
  });

  it("keeps them clear of the internal-error markers", () => {
    for (const [name, message] of Object.entries(SERVER_MESSAGES)) {
      expect(message, `${name} must not contain undefined/null/NaN`).not.toMatch(/\b(undefined|null|NaN)\b/);
      expect(message, `${name} must not look like a stack or SQL`).not.toMatch(/\bat \w+ \(|SELECT |INSERT /);
    }
  });
});

describe("the codes that DO get static copy", () => {
  it("rewords ACCOUNT_LOCKED away from 'your account is locked'", () => {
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
    expect(source).toContain('e.code?.startsWith("VELOCITY_")');
  });

  it("returns the customer to the PIN step on STEP_UP_REQUIRED", () => {
    const stepUp = source.slice(source.indexOf('e.code === "STEP_UP_REQUIRED"'));
    expect(stepUp.slice(0, 400)).toContain('setStep("pin")');
  });

  it("declares the handler once rather than twice", () => {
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
    expect(source).toContain('loginBlock.recovery === "password_reset"');
    expect(source).toContain('loginBlock.recovery === "support"');
    expect(source).not.toContain('loginBlock.recovery === "facial_verification"');
  });

  it("does not read fields the server only sends for real accounts", () => {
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
    expect(source).toContain("link-facial-reset-password");
    expect(source).toContain("button-facial-back");
  });

  it("does not sign the customer in on a passed face check", () => {
    const success = source.slice(source.indexOf("facialUnlockMutation"), source.indexOf("onError", source.indexOf("facialUnlockMutation")));
    expect(success).not.toContain('navigate("/")');
    expect(success).toContain("Enter your password to finish signing in.");
  });
});
