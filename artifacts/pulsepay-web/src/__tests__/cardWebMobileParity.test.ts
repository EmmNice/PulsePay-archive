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

describe("the Visa letterforms are the same paths", () => {
  /*
   * Compared literally. Two hand-authored wordmarks that merely look similar is how
   * the same account ends up looking like two different products, which is the drift
   * `CardItem.tsx`'s own header says it was written to stop.
   */
  const paths = (src: string) =>
    [...src.matchAll(/d="(M(?:10 6|63 6|104 7\.5|124 6)[^"]*)"/g)].map((m) =>
      m[1].replace(/\s+/g, " ").trim(),
    );

  it("finds all four glyphs on each platform", () => {
    expect(paths(web)).toHaveLength(4);
    expect(paths(mobile)).toHaveLength(4);
  });

  it("the glyph paths are identical", () => {
    expect(paths(web)).toEqual(paths(mobile));
  });

  it("both crop the viewBox to the ink", () => {
    // Untrimmed, the ink starts at x=10 and ends at x=132, so the mark sits visibly
    // off-centre in its slot.
    expect(web).toMatch(/viewBox="8 3 124 40"/);
    expect(mobile).toMatch(/viewBox="8 3 124 40"/);
  });

  it("punches the A counter with evenodd on both", () => {
    /*
     * Under the default nonzero rule the hole only appears if the inner contour winds
     * opposite to the outer one — a silent dependency on the order the points were
     * typed. Without it the A is a solid blob.
     */
    expect(web).toMatch(/fillRule="evenodd"/);
    expect(mobile).toMatch(/fillRule="evenodd"/);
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
