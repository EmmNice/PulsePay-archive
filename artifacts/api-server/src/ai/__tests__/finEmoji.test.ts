import { describe, it, expect } from "vitest";

import { polishFinReply, stripEmoji } from "../finPolish.js";
import { buildFinVoiceStandard } from "../prompts/finVoice.js";

describe("emoji are removed from a reply", () => {
  it("removes a lone pictograph and says something instead", () => {
    expect(stripEmoji("👍")).toEqual({ text: "Understood.", stripped: true });
  });

  it("never returns an empty reply", () => {
    for (const only of ["👍", "🙂", "✅", "👍🏽", "🎉🎉🎉", "⚠️"]) {
      const { text } = stripEmoji(only);
      expect(text.length, only).toBeGreaterThan(0);
    }
  });

  it("removes an emoji from inside a sentence and closes the gap", () => {
    expect(stripEmoji("Your transfer went through ✅ — nothing else to do.").text).toBe(
      "Your transfer went through — nothing else to do.",
    );
  });

  it("removes a trailing emoji without eating the full stop", () => {
    expect(stripEmoji("Your balance is ₦500.00. 🙂").text).toBe("Your balance is ₦500.00.");
  });

  it("removes skin-tone modifiers and zero-width joiners, not just the base glyph", () => {
    const { text } = stripEmoji("Done 👍🏿 and 👨‍👩‍👧 noted");
    expect(text).toBe("Done and noted");
    expect(text).not.toMatch(/[\u{1F3FB}-\u{1F3FF}\u{200D}]/u);
  });

  it("removes the legacy dingbats that render in colour", () => {
    for (const glyph of ["⚠️", "☎️", "✂️", "❗", "™️"]) {
      expect(stripEmoji(`Note ${glyph} here`).stripped, glyph).toBe(true);
    }
  });

  it("leaves the punctuation Fin is supposed to use", () => {
    const kept = "Go to Services → Support. Your balance is ₦500.00 — spent $12.40 · 3 items.";
    expect(stripEmoji(kept)).toEqual({ text: kept, stripped: false });
  });

  it("leaves a reply with no emoji completely untouched", () => {
    const plain = "Your current balance is **₦500.00**.";
    expect(stripEmoji(plain)).toEqual({ text: plain, stripped: false });
  });

  it("never alters a figure", () => {
    const { text } = stripEmoji("You spent ₦3,885.00 across 8 transactions 📊");
    expect(text).toContain("₦3,885.00");
    expect(text).toContain("8 transactions");
  });
});

describe("polish runs both rules together", () => {
  it("reports the emoji removal", () => {
    const { text, report } = polishFinReply("Your balance is ₦500.00. 🙂");
    expect(text).toBe("Your balance is ₦500.00.");
    expect(report.strippedEmoji).toBe(true);
    expect(report.strippedTrailingOffer).toBe(false);
  });

  it("strips the emoji BEFORE looking for a trailing offer", () => {
    const { text, report } = polishFinReply(
      "Your balance is ₦500.00.\nIs there anything else I can help with? 🙂",
    );
    expect(text).toBe("Your balance is ₦500.00.");
    expect(report.strippedEmoji).toBe(true);
    expect(report.strippedTrailingOffer).toBe(true);
  });

  it("does not return a blank bubble when both rules strip everything", () => {
    const { text } = polishFinReply("Anything else I can help with? 🙂");
    expect(text.trim().length).toBeGreaterThan(0);
  });

  it("leaves a normal financial answer alone", () => {
    const answer = "You've spent ₦3,885.00 so far in August 2026, across 8 transactions.";
    const { text, report } = polishFinReply(answer);
    expect(text).toBe(answer);
    expect(report.strippedEmoji).toBe(false);
    expect(report.strippedMarkup).toBe(false);
  });
});

describe("the prompt states the rule outright", () => {
  it("does not leave it as one clause in a list", () => {
    const standard = buildFinVoiceStandard();
    expect(standard).toMatch(/NEVER USE AN EMOJI OR PICTOGRAPH/);
    expect(standard).toMatch(/Asked "ok", the correct reply is a word, never a symbol/);
  });

  it("carries no emoji itself", () => {
    expect(buildFinVoiceStandard()).not.toMatch(/\p{Extended_Pictographic}/u);
  });
});
