/**
 * The card looks like the same product on both platforms.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS FILE EXISTS
 * ─────────────────────────────────────────────────────────────────────────────
 * `CardItem.tsx` (mobile) and `VirtualCards.tsx` (web) draw the same card from two
 * independent implementations, and they had drifted twice in ways nobody noticed:
 *
 *   - Neither had any Visa artwork. Both handled only Mastercard and rendered every
 *     other network as the literal string in `card_type` — and since that column
 *     DEFAULTS to `'VISA'`, that was the majority of cards on the platform.
 *   - Both drew the Mastercard circles translucent and overlapping, with centres
 *     0.72 diameters apart. The official symbol is 1.55:1, i.e. 0.55 apart, with the
 *     intersection as its own shape in `#FF5F00`.
 *   - Web's transaction list rendered `tx.description` — the raw acquirer descriptor —
 *     while the server had been sending a cleaned `displayLabel` and a `merchant`
 *     object with logo URLs on every row. The data was in the response and nothing
 *     read it.
 *
 * Reading both files as text is crude. It is also the only way to assert "these two
 * independent implementations agree" without rendering both, and the drift it catches
 * is invisible in either file on its own.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const REPO = path.resolve(process.cwd(), "../..");
const web = fs.readFileSync(path.join(REPO, "artifacts/pulsepay-web/src/pages/VirtualCards.tsx"), "utf8");
const mobile = fs.readFileSync(path.join(REPO, "artifacts/pulsepay-mobile/components/CardItem.tsx"), "utf8");

describe("both platforms draw both networks", () => {
  it("web has a Visa mark", () => {
    expect(web).toMatch(/function VisaLogo/);
  });

  it("mobile has a Visa mark", () => {
    expect(mobile).toMatch(/function VisaMark/);
  });

  it("both route VISA to it rather than printing the word", () => {
    expect(web).toMatch(/network === "VISA"/);
    expect(mobile).toMatch(/network === 'VISA'/);
  });

  it("both still refuse to invent artwork for an unknown network", () => {
    /*
     * The pre-existing rule, and it matters more now that two networks ARE drawn.
     * Printing a network logo on a card issued by a different network tells a customer
     * their card works somewhere it does not. Verve is the live case.
     */
    expect(web).toMatch(/\{network \|\| "CARD"\}/);
    expect(mobile).toMatch(/cardType\?\.trim\(\) \|\| 'CARD'/);
  });
});

describe("the Mastercard geometry agrees, and is correct", () => {
  it("uses 0.55 diameters between centres on both", () => {
    /*
     * Not 0.72. Rendered side by side at 0.72, 0.62 and 0.55, only 0.55 gives the
     * official 1.55:1 proportion; at 0.72 the lens is a sliver and the mark reads as
     * two circles grazing each other.
     */
    expect(web).toMatch(/size \* 0\.55/);
    expect(mobile).toMatch(/size \* 0\.55/);
  });

  it("draws the interlock as a third colour on both", () => {
    for (const [name, src] of [["web", web], ["mobile", mobile]] as const) {
      expect(src, `${name} lost the lens`).toContain("#FF5F00");
      expect(src, `${name} lost the red circle`).toContain("#EB001B");
      expect(src, `${name} lost the yellow circle`).toContain("#F79E1B");
    }
  });

  it("no longer fakes the overlap with opacity", () => {
    // A translucent overlap takes its colour from whatever gradient is behind it, so
    // the mark changed colour across its own width.
    expect(web).not.toMatch(/opacity-95/);
  });

  it("clips the lens to the exact circle intersection rather than approximating it", () => {
    expect(web).toMatch(/clipPath/);
    expect(mobile).toMatch(/clipPath/);
  });
});

describe("the scheme marks are the same artwork on both platforms", () => {
  /*
   * This used to compare FOUR hand-plotted glyph paths, matched by their leading
   * coordinates (`M10 6`, `M63 6`, …). That was the right test for what existed: two
   * hand-authored wordmarks that merely look similar is how one account comes to look
   * like two different products.
   *
   * There is now one path, and it is not hand-authored — it is the real Visa wordmark
   * from `aaronfagan/svg-credit-card-payment-icons` (Apache-2.0). So the assertion gets
   * stronger rather than weaker: instead of four silhouettes agreeing with each other,
   * both platforms must carry the SAME single path, byte for byte, with no interpretation
   * on either side.
   */
  const wordmark = (src: string): string | null => {
    const at = src.indexOf("VISA_WORDMARK_PATH =");
    if (at === -1) return null;
    const decl = src.slice(at, src.indexOf(";", at));
    // The constant is a concatenation of quoted chunks; rejoin them and drop the seams.
    const chunks = [...decl.matchAll(/["']([^"']*)["']/g)].map((m) => m[1]);
    return chunks.length ? chunks.join("").replace(/\s+/g, " ").trim() : null;
  };

  it("both platforms declare the wordmark as one extracted path", () => {
    expect(wordmark(web), "web must use the real artwork, not plotted glyphs").toBeTruthy();
    expect(wordmark(mobile), "mobile must use the real artwork too").toBeTruthy();
  });

  it("the path is byte-identical across the two apps", () => {
    expect(wordmark(web)).toEqual(wordmark(mobile));
  });

  it("the path is the extracted artwork and not a redraw", () => {
    /*
     * Spot-checks against the source file rather than a length check: the first and last
     * commands, and the `A` counter's subpath. A redraw would not reproduce these
     * coordinates, and a truncated copy-paste would not end where the source ends.
     */
    const w = wordmark(web)!;
    expect(w.startsWith("M489.823 143.111")).toBe(true);
    expect(w.endsWith("M638.848 202.356L655.473 280.061H610.935L638.848 202.356Z")).toBe(true);
    // Four ZM/Z-separated contours: the S, the V, the I and the A-with-its-counter.
    expect(w.match(/Z/g)!.length).toBeGreaterThanOrEqual(5);
  });

  it("both crop the viewBox to the ink", () => {
    /*
     * The source plate is 780×500 and mostly Visa blue; the wordmark occupies
     * x 60.2→719.8, y 143.1→356.9. Untrimmed, the mark renders small and off-centre in
     * its slot — the same defect the old `8 3 124 40` crop existed to fix, one plate on.
     */
    expect(web).toMatch(/viewBox="60 143 660 214"/);
    expect(mobile).toMatch(/viewBox="60 143 660 214"/);
  });

  it("punches the A counter with evenodd on both", () => {
    /*
     * Under the default nonzero rule the hole only appears if the inner contour winds
     * opposite to the outer one — a silent dependency on the source's point order.
     * Without it the A is a solid blob.
     */
    expect(web).toMatch(/fillRule="evenodd"/);
    expect(mobile).toMatch(/fillRule="evenodd"/);
  });

  it("Verve gets the same measured lockup on both, not a text fallback", () => {
    /*
     * Every naira card is a Verve card, so the text fallback was the branding on the
     * default product rather than a fallback. The numbers below are measured off the
     * reference artwork (panel 2.564:1; disc at 22.82% × 47.8%, radius 36.73% of height),
     * and they are pinned on BOTH platforms because a lockup that differs between the two
     * apps is the drift this file exists to catch.
     */
    for (const [name, src] of [["web", web], ["mobile", mobile]] as const) {
      expect(src, `${name} renders a Verve lockup`).toMatch(/Verve(Logo|Mark)/);
      expect(src, `${name} uses the sampled navy`).toContain("#00425F");
      expect(src, `${name} uses the sampled red`).toContain("#EE312A");
      expect(src, `${name} keeps the measured panel ratio`).toContain("2.564");
      expect(src, `${name} keeps the measured disc centre`).toContain("0.2282");
      expect(src, `${name} keeps the measured disc radius`).toContain("0.3673");
    }
  });

  it("gives the three marks comparable visual weight", () => {
    /*
     * The report was that Mastercard looked finished and the others did not, and the
     * mechanism was sizing: the marks had been WIDTH-matched, which is wrong when one is a
     * symbol with a wordmark stacked under it (~32pt tall) and another is a single line of
     * type (~12pt at width 38). Pinned as numbers because that is what the requirement is.
     */
    for (const [name, src] of [["web", web], ["mobile", mobile]] as const) {
      expect(src, `${name} sizes Mastercard at 24`).toMatch(/Mastercard(Logo|Mark) size=\{24\}/);
      expect(src, `${name} sizes Visa at 48, not 38`).toMatch(/Visa(Logo|Mark) width=\{48\}/);
      expect(src, `${name} sizes Verve at 26`).toMatch(/Verve(Logo|Mark) height=\{26\}/);
    }
  });
});

describe("the transaction list uses what the server sends", () => {
  it("web prefers the merchant label over the raw descriptor", () => {
    expect(web).toMatch(/tx\.merchant\?\.label \|\| tx\.displayLabel \|\| tx\.description/);
  });

  it("web renders a merchant logo", () => {
    expect(web).toMatch(/function MerchantLogo/);
    expect(web).toMatch(/<MerchantLogo/);
  });

  it("web always paints the tile under the logo", () => {
    // So there is no state in which the row shows a blank square mid-decode.
    const at = web.indexOf("function MerchantLogo");
    const body = web.slice(at, at + 2200);
    expect(body).toMatch(/backgroundColor: bg/);
    expect(body).toMatch(/onError=\{\(\) => setFailed\(true\)\}/);
  });

  it("web refuses a non-https logo url", () => {
    // Mixed content on an https page renders as a broken square rather than falling
    // back to the tile.
    const at = web.indexOf("function MerchantLogo");
    const body = web.slice(at, at + 2200);
    expect(body).toMatch(/startsWith\("https:\/\/"\)/);
  });
});

describe("neither card takes its colours from a merchant", () => {
  it("keeps the PulsePay colourways on web", () => {
    /*
     * Explicitly requested and easy to undo by accident. The card is PulsePay's, not
     * whoever the customer last paid — merchant branding belongs in the transaction
     * feed below it.
     *
     * The specific hexes moved once (the tinted face went from the UI accent at full
     * saturation to a deep oxblood, and graphite was warmed off pure grey), so pinning
     * literals here would just be a second place to update. What is asserted instead is
     * the property that actually matters and that a copy-paste cannot satisfy by
     * accident: web's two ramps are the SAME colours as mobile's, so one account's card
     * cannot look like two products depending on which app opens it.
     */
    const visual = web.slice(web.indexOf("function CardVisual"));
    const body = visual.slice(0, visual.indexOf("\n}\n"));
    expect(body).not.toMatch(/merchant/i);
  });

  it("web and mobile draw the card from the same two ramps", () => {
    /*
     * Read out of mobile's own constants rather than restated here, so this test cannot
     * drift from the source it is checking against.
     */
    const stops = (name: string): string[] => {
      const line = mobile.split("\n").find((l) => l.includes(`const ${name} =`));
      expect(line, `${name} is gone from mobile`).toBeTruthy();
      return [...line!.matchAll(/#[0-9A-Fa-f]{6}/g)].map((m) => m[0]);
    };

    const graphite = stops("GRAPHITE_STOPS");
    const burgundy = stops("BURGUNDY_STOPS");
    expect(graphite.length).toBeGreaterThan(2);
    expect(burgundy.length).toBeGreaterThan(2);

    for (const hex of [...graphite, ...burgundy]) {
      expect(web, `web is missing mobile's ${hex}`).toContain(hex);
    }
  });
});
