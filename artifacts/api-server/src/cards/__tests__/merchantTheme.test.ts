import { describe, it, expect } from "vitest";
import { paletteFor, markFor } from "../merchantTheme";

describe("paletteFor", () => {
  it("gives the same merchant the same colour every time", () => {
    /*
     * The property the whole design rests on. A tile that changed colour between
     * renders, devices or redeploys would make the transaction list flicker and
     * destroy the colour's only purpose, which is recognition.
     */
    const first = paletteFor("netflix");
    for (let i = 0; i < 50; i += 1) {
      expect(paletteFor("netflix")).toEqual(first);
    }
  });

  it("gives different merchants different colours, at least usually", () => {
    const keys = ["netflix", "spotify", "uber", "jumia", "amakafoods", "konga", "apple"];
    const colours = new Set(keys.map((k) => paletteFor(k).bg));
    // Not asserting all-distinct: a hash into ten buckets will collide, and
    // pretending otherwise would be a test that fails on an innocent key change.
    expect(colours.size).toBeGreaterThan(1);
  });

  it("always returns a usable colour pair, even for junk input", () => {
    // An unparseable descriptor is a NORMAL row that still has to render.
    for (const input of [null, undefined, "", "   ", "!!!"]) {
      const p = paletteFor(input as any);
      expect(p.bg).toMatch(/^#[0-9A-Fa-f]{6}$/);
      expect(p.fg).toMatch(/^#[0-9A-Fa-f]{6}$/);
    }
  });

  it("never returns a red or green tile", () => {
    /*
     * Those two colours mean "failed" and "succeeded" everywhere else in this app.
     * A merchant tile that happened to be red would read as an alarm about the
     * payment rather than as branding.
     */
    const keys = Array.from({ length: 200 }, (_, i) => `merchant${i}`);
    for (const key of keys) {
      const { bg } = paletteFor(key);
      const r = parseInt(bg.slice(1, 3), 16);
      const g = parseInt(bg.slice(3, 5), 16);
      const b = parseInt(bg.slice(5, 7), 16);
      // Not "dominantly red" and not "dominantly green".
      expect(r > g + 60 && r > b + 60).toBe(false);
      expect(g > r + 60 && g > b + 60).toBe(false);
    }
  });
});

describe("markFor", () => {
  it("takes the initials of the first two words", () => {
    expect(markFor("Amaka Foods")).toBe("AF");
    expect(markFor("The Body Shop")).toBe("TB");
  });

  it("takes the first two letters of a single word", () => {
    expect(markFor("Netflix")).toBe("NE");
    expect(markFor("Uber")).toBe("UB");
  });

  it("handles a name starting with a numeral", () => {
    expect(markFor("7UP Bottling")).toBe("7B");
    expect(markFor("9mobile")).toBe("9M");
  });

  it("returns a question mark rather than an empty tile", () => {
    /*
     * A blank coloured square looks like a rendering bug; "?" looks like missing
     * data, which is what it is.
     */
    for (const input of [null, undefined, "", "   ", "***"]) {
      expect(markFor(input as any)).toBe("?");
    }
  });

  it("never returns more than two characters", () => {
    // A merchant list is dense; longer strings stop fitting the circle.
    for (const name of ["Netflix", "A B C D E", "Verylongmerchantname", "X"]) {
      expect(markFor(name).length).toBeLessThanOrEqual(2);
    }
  });
});
