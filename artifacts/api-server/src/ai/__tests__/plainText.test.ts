/**
 * No asterisks in a customer's chat bubble.
 *
 * Reported twice. The support chat renders plain text, and the model was replying in markdown, so a
 * customer asking how to pay for electricity read "1. **Choose your distribution company**" with the
 * markers visible. The prompt now forbids markdown as well, but the prompt is a request; this is the
 * guarantee, and these tests are what stop it eroding.
 */
import { describe, expect, it } from "vitest";

import { toPlainText } from "../plainText.js";

describe("toPlainText", () => {
  it("removes the bold markers the customer was seeing", () => {
    expect(toPlainText("1. **Choose your distribution company** (e.g. EEDC, IKEDC)")).toBe(
      "1. Choose your distribution company (e.g. EEDC, IKEDC)",
    );
    expect(toPlainText("For **prepaid meters**, the token comes back once payment completes")).toBe(
      "For prepaid meters, the token comes back once payment completes",
    );
  });

  it("keeps the steps and the line breaks, because the customer needs them", () => {
    const reply = toPlainText(
      "Here's how it works:\n\n1. **Choose your company**\n2. **Select prepaid**\n3. **Enter your meter number**",
    );
    expect(reply).toBe(
      "Here's how it works:\n\n1. Choose your company\n2. Select prepaid\n3. Enter your meter number",
    );
  });

  it("handles italic, bold-italic and underscore spellings", () => {
    expect(toPlainText("this is *important* and ***critical*** and __also this__")).toBe(
      "this is important and critical and also this",
    );
  });

  it("turns markdown bullets into a real bullet character", () => {
    expect(toPlainText("- send money\n- pay a bill\n* something else")).toBe(
      "• send money\n• pay a bill\n• something else",
    );
  });

  it("strips headings, inline code and fences", () => {
    expect(toPlainText("### Steps\nUse `1111111111111` to test")).toBe(
      "Steps\nUse 1111111111111 to test",
    );
    expect(toPlainText("```json\n{\"a\":1}\n```")).toBe('{"a":1}');
  });

  it("leaves the handover sentinel intact and detectable", () => {
    // The route decides escalation with /\[HANDOVER\]\s*$/i, so this must survive verbatim.
    const out = toPlainText("I am transferring you to a live support specialist.\n\n**[HANDOVER]**");
    expect(out.endsWith("[HANDOVER]")).toBe(true);
    expect(/\[HANDOVER\]\s*$/i.test(out)).toBe(true);
  });

  it("does not eat arithmetic or a lone asterisk mid-sentence", () => {
    // A stray marker must still never reach the customer, but nothing else should be swallowed with it.
    expect(toPlainText("2 * 200 = 400")).toBe("2  200 = 400");
    expect(toPlainText("no markers here at all")).toBe("no markers here at all");
  });

  it("never leaves an asterisk behind, whatever shape it arrived in", () => {
    const nasty = "**unclosed and *ragged\n***\n- **bold bullet**";
    expect(toPlainText(nasty)).not.toContain("*");
  });

  it("keeps a naira figure and a reference readable", () => {
    expect(toPlainText("Your balance is **₦3,661.00** — reference `REF-PP-541461`.")).toBe(
      "Your balance is ₦3,661.00 — reference REF-PP-541461.",
    );
  });

  it("renders a link as words plus the address", () => {
    expect(toPlainText("See [our fees](https://pulsepay.com.ng/fees) for details")).toBe(
      "See our fees (https://pulsepay.com.ng/fees) for details",
    );
  });
});
