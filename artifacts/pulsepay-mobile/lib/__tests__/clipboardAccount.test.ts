// What the transfer screens may offer from the clipboard. The clipboard can hold passwords, codes
// or private messages, and a frequently wrong offer teaches people to tap without reading, so these
// tests pin what the parser refuses.

import { beforeEach, describe, expect, it } from "vitest";

import {
  accountNumberFromClipboard,
  shouldOfferClipboardAccount,
  formatAccountForDisplay,
  markClipboardAccountSettled,
  isClipboardAccountSettled,
  settledClipboardAccounts,
  resetSettledClipboardAccounts,
} from "../clipboardAccount";

describe("a bare account number is recognised", () => {
  it("takes ten plain digits", () => {
    expect(accountNumberFromClipboard("0123456789")).toBe("0123456789");
  });

  it("tolerates the spacing people actually copy", () => {
    // Bank apps and chat messages group the digits.
    for (const copied of ["0123 456 789", "012-345-6789", "  0123456789  ", "0123\u00a0456\u00a0789"]) {
      expect(accountNumberFromClipboard(copied), copied).toBe("0123456789");
    }
  });

  it("finds one in a short sentence when it is the only number there", () => {
    for (const copied of [
      "Please send to 0123456789",
      "my account is 0123456789 thanks",
      "0123456789 GTBank",
    ]) {
      expect(accountNumberFromClipboard(copied), copied).toBe("0123456789");
    }
  });
});

describe("what it refuses, and why", () => {
  it("refuses anything that is not exactly ten digits", () => {
    // A NUBAN has one length. Nine digits is a typo, eleven is something else.
    for (const copied of ["012345678", "01234567890", "1", ""]) {
      expect(accountNumberFromClipboard(copied), copied).toBeNull();
    }
  });

  it("never trims a longer number down to ten", () => {
    // A 16-digit card number must never become an account number by truncation.
    expect(accountNumberFromClipboard("4111111111111111")).toBeNull();
    expect(accountNumberFromClipboard("4111 1111 1111 1111")).toBeNull();
  });

  it("refuses a one-time code", () => {
    // Rejected by length, without matching on the word "OTP".
    for (const copied of ["123456", "Your PulsePay code is 483920"]) {
      expect(accountNumberFromClipboard(copied), copied).toBeNull();
    }
  });

  it("gives up when two numbers compete", () => {
    // "Send 5000 to 0123456789" has two numbers; guessing could put the amount in the account field.
    expect(accountNumberFromClipboard("Send 5000 to 0123456789")).toBeNull();
    expect(accountNumberFromClipboard("0123456789 or 9876543210")).toBeNull();
  });

  it("drops anything email or link shaped", () => {
    for (const copied of [
      "ada@example.com",
      "https://example.com/0123456789",
      "www.example.com 0123456789",
    ]) {
      expect(accountNumberFromClipboard(copied), copied).toBeNull();
    }
  });

  it("ignores a copied paragraph", () => {
    // Somebody who copied an essay was not trying to paste an account number.
    expect(accountNumberFromClipboard(`${"word ".repeat(60)}0123456789`)).toBeNull();
  });

  it("handles nothing at all without throwing", () => {
    expect(accountNumberFromClipboard(null)).toBeNull();
    expect(accountNumberFromClipboard(undefined)).toBeNull();
    expect(accountNumberFromClipboard("   ")).toBeNull();
  });
});

describe("when the offer is actually worth showing", () => {
  const base = { candidate: "0123456789", current: "", dismissed: [] as string[] };

  it("shows on an empty field", () => {
    expect(shouldOfferClipboardAccount(base)).toBe(true);
  });

  it("stays quiet once the customer starts typing", () => {
    // Do not replace digits while the customer is typing.
    expect(shouldOfferClipboardAccount({ ...base, current: "01" })).toBe(false);
  });

  it("stays quiet when the field already holds that number", () => {
    expect(shouldOfferClipboardAccount({ ...base, current: "0123456789" })).toBe(false);
  });

  it("does not come back after being dismissed", () => {
    expect(shouldOfferClipboardAccount({ ...base, dismissed: ["0123456789"] })).toBe(false);
  });

  it("never offers the customer their own account number", () => {
    // The customer's own number is the most-copied number in the app, and a transfer to it cannot succeed.
    expect(
      shouldOfferClipboardAccount({ ...base, ownAccountNumber: "0123456789" }),
    ).toBe(false);
    expect(
      shouldOfferClipboardAccount({ ...base, ownAccountNumber: "0123 456 789" }),
    ).toBe(false);
  });

  it("still offers somebody else's number when the customer's own is known", () => {
    expect(
      shouldOfferClipboardAccount({ ...base, ownAccountNumber: "9876543210" }),
    ).toBe(true);
  });

  it("shows nothing when there is no candidate", () => {
    expect(shouldOfferClipboardAccount({ ...base, candidate: null })).toBe(false);
  });
});

describe("how it reads on screen", () => {
  it("groups the digits so they can be checked against the source", () => {
    expect(formatAccountForDisplay("0123456789")).toBe("0123 456 789");
  });

  it("leaves anything unexpected alone rather than mangling it", () => {
    expect(formatAccountForDisplay("12345")).toBe("12345");
  });
});

describe("the screens offer rather than fill", () => {
  const read = (p: string) =>
    require("node:fs").readFileSync(
      require("node:path").join(__dirname, "..", "..", p),
      "utf8",
    ) as string;

  /*
   * `setAccountNumber` / `setIdentifier` must only be reached from a press handler, never from the
   * clipboard read, so no number enters a transfer field without the customer choosing it.
   */
  it("only writes the number inside an onPress", () => {
    for (const [file, setter] of [
      ["app/send-external.tsx", "setAccountNumber(clipboardAccount.suggestion"],
      ["app/send-internal.tsx", "setIdentifier(clipboardAccount.suggestion"],
    ] as const) {
      const src = read(file);
      const at = src.indexOf(setter);
      expect(at, `${file} should apply the suggestion`).toBeGreaterThan(-1);
      // The nearest preceding handler must be an onPress.
      const before = src.slice(Math.max(0, at - 200), at);
      expect(before, `${file} must apply it from a press`).toContain("onPress");
    }
  });

  it("stops reading the clipboard outside the entry step", () => {
    // No paste banner over a review sheet or a PIN screen.
    expect(read("app/send-external.tsx")).toContain("enabled: step === 'form'");
    expect(read("app/send-internal.tsx")).toContain("enabled: step === 'recipient'");
  });

  it("passes the customer's own account through, so it can be excluded", () => {
    for (const file of ["app/send-external.tsx", "app/send-internal.tsx"]) {
      expect(read(file), file).toContain("ownAccountNumber: ownAccount.accountNumber");
    }
  });

  it("offers a way to dismiss it", () => {
    for (const file of ["app/send-external.tsx", "app/send-internal.tsx"]) {
      expect(read(file), file).toContain("clipboardAccount.dismiss");
    }
  });
});

describe("the clipboard is only ever read on a transfer screen", () => {
  const read = (p: string) =>
    require("node:fs").readFileSync(
      require("node:path").join(__dirname, "..", "..", p),
      "utf8",
    ) as string;

  it("checks for text before reading, so no banner shows for an image or an empty clipboard", () => {
    const hook = read("hooks/useClipboardAccountSuggestion.ts");
    const has = hook.indexOf("hasStringAsync");
    const get = hook.indexOf("getStringAsync");
    expect(has).toBeGreaterThan(-1);
    expect(get).toBeGreaterThan(has);
  });

  it("reads on focus rather than on mount or on app launch", () => {
    const hook = read("hooks/useClipboardAccountSuggestion.ts");
    expect(hook).toContain("useFocusEffect");
    expect(hook).not.toMatch(/useEffect\(\s*\(\)\s*=>\s*\{[\s\S]{0,200}getStringAsync/);
  });

  it("fails silently, because this is a convenience nobody asked for", () => {
    expect(read("hooks/useClipboardAccountSuggestion.ts")).toMatch(/catch\s*\{/);
  });

  /*
   * Home and the two transfer screens only. The clipboard is read only where an account number is
   * plausibly what the customer wants, not on bills, cards or settings.
   */
  it("is wired into the three screens where an account number is the point, and nowhere else", () => {
    const { execSync } = require("node:child_process");
    const out = execSync(
      "grep -rl useClipboardAccountSuggestion app components || true",
      { cwd: require("node:path").join(__dirname, "..", ".."), encoding: "utf8" },
    ) as string;
    const files = out.split("\n").filter(Boolean).sort();
    expect(files).toEqual([
      "app/(tabs)/index.tsx",
      "app/send-external.tsx",
      "app/send-internal.tsx",
    ]);
  });

  it("routes from home into the transfer flow rather than doing anything itself", () => {
    // The home card is a shortcut into the send screen. It must not attempt a transfer, and the name
    // lookup on that screen still has to confirm the owner.
    const home = read("app/(tabs)/index.tsx");
    const at = home.indexOf("home-clipboard-suggestion");
    expect(at).toBeGreaterThan(-1);
    const block = home.slice(Math.max(0, at - 700), at);
    expect(block).toContain("router.push");
    expect(block).toContain("'/send-external'");
  });
});


// Settled numbers live in module state because `HomeScreen` is keyed on `useScreenInstance('/')` and
// remounts on every return, including a tab switch, which would discard a ref.

describe("a settled number stays settled", () => {
  beforeEach(() => {
    resetSettledClipboardAccounts();
  });

  it("is not offered again after being dismissed", () => {
    const base = { candidate: "0123456789", current: "", dismissed: [] as string[] };
    expect(shouldOfferClipboardAccount({ ...base, dismissed: settledClipboardAccounts() })).toBe(true);

    markClipboardAccountSettled("0123456789");

    expect(shouldOfferClipboardAccount({ ...base, dismissed: settledClipboardAccounts() })).toBe(
      false,
    );
  });

  it("survives what a remount would destroy", () => {
    // Module state survives the screen being rebuilt.
    markClipboardAccountSettled("0123456789");
    expect(isClipboardAccountSettled("0123456789")).toBe(true);
    // A fresh read of the store, as a newly mounted component would do.
    expect(settledClipboardAccounts()).toContain("0123456789");
  });

  it("is shared across screens, so dismissing on home settles it for the transfer screen too", () => {
    // One store for all screens.
    markClipboardAccountSettled("0123456789");
    for (const current of ["", ""]) {
      expect(
        shouldOfferClipboardAccount({
          candidate: "0123456789",
          current,
          dismissed: settledClipboardAccounts(),
        }),
      ).toBe(false);
    }
  });

  it("still offers a DIFFERENT number", () => {
    // Settling one must not silence the feature.
    markClipboardAccountSettled("0123456789");
    expect(
      shouldOfferClipboardAccount({
        candidate: "9876543210",
        current: "",
        dismissed: settledClipboardAccounts(),
      }),
    ).toBe(true);
  });

  it("ignores formatting when matching", () => {
    markClipboardAccountSettled("0123 456 789");
    expect(isClipboardAccountSettled("0123456789")).toBe(true);
  });

  it("ignores an empty or junk value rather than poisoning the store", () => {
    markClipboardAccountSettled("");
    markClipboardAccountSettled("abc");
    expect(settledClipboardAccounts()).toEqual([]);
  });
});

describe("the hook records settling outside the state updater", () => {
  const hook = require("node:fs").readFileSync(
    require("node:path").join(__dirname, "..", "..", "hooks", "useClipboardAccountSuggestion.ts"),
    "utf8",
  ) as string;

  it("does not keep the settled list in a ref that a remount would discard", () => {
    expect(hook).toContain("markClipboardAccountSettled");
    expect(hook).toContain("settledClipboardAccounts()");
    expect(hook).not.toMatch(/settled\.current\s*=/);
  });

  it("never mutates the store from inside setSuggestion", () => {
    // A state updater must be pure; React may call it more than once.
    const at = hook.indexOf("setSuggestion((");
    expect(at, "there should be no updater-form setSuggestion left").toBe(-1);
  });

  it("clears the offer and records it in the same handler", () => {
    const settle = hook.slice(hook.indexOf("const settle"), hook.indexOf("return { suggestion"));
    expect(settle).toContain("markClipboardAccountSettled");
    expect(settle).toContain("setSuggestion(null)");
  });
});

describe("accepting from home settles before navigating away", () => {
  const home = require("node:fs").readFileSync(
    require("node:path").join(__dirname, "..", "..", "app", "(tabs)", "index.tsx"),
    "utf8",
  ) as string;

  it("records the acceptance before the push, not after", () => {
    // Settling first keeps the number settled even if the screen is rebuilt on the way back.
    const at = home.indexOf("home-clipboard-suggestion");
    const block = home.slice(Math.max(0, at - 800), at);
    const accept = block.lastIndexOf("clipboardAccount.accept()");
    const push = block.lastIndexOf("router.push");
    expect(accept, "accept() should be called").toBeGreaterThan(-1);
    expect(push, "router.push should be called").toBeGreaterThan(-1);
    expect(accept).toBeLessThan(push);
  });
});
