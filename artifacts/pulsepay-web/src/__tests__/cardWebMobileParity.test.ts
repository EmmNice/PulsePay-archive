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
    expect(web).toMatch(/\{network \|\| "CARD"\}/);
    expect(mobile).toMatch(/cardType\?\.trim\(\) \|\| 'CARD'/);
  });
});

describe("the Mastercard geometry agrees, and is correct", () => {
  it("uses 0.55 diameters between centres on both", () => {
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
    expect(web).not.toMatch(/opacity-95/);
  });

  it("clips the lens to the exact circle intersection rather than approximating it", () => {
    expect(web).toMatch(/clipPath/);
    expect(mobile).toMatch(/clipPath/);
  });
});

describe("the scheme marks are the same artwork on both platforms", () => {
  const wordmark = (src: string): string | null => {
    const at = src.indexOf("VISA_WORDMARK_PATH =");
    if (at === -1) return null;
    const decl = src.slice(at, src.indexOf(";", at));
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
    const w = wordmark(web)!;
    expect(w.startsWith("M489.823 143.111")).toBe(true);
    expect(w.endsWith("M638.848 202.356L655.473 280.061H610.935L638.848 202.356Z")).toBe(true);
    expect(w.match(/Z/g)!.length).toBeGreaterThanOrEqual(5);
  });

  it("both crop the viewBox to the ink", () => {
    expect(web).toMatch(/viewBox="60 143 660 214"/);
    expect(mobile).toMatch(/viewBox="60 143 660 214"/);
  });

  it("punches the A counter with evenodd on both", () => {
    expect(web).toMatch(/fillRule="evenodd"/);
    expect(mobile).toMatch(/fillRule="evenodd"/);
  });

  it("Verve gets the same measured lockup on both, not a text fallback", () => {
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
    const at = web.indexOf("function MerchantLogo");
    const body = web.slice(at, at + 2200);
    expect(body).toMatch(/backgroundColor: bg/);
    expect(body).toMatch(/onError=\{\(\) => setFailed\(true\)\}/);
  });

  it("web refuses a non-https logo url", () => {
    const at = web.indexOf("function MerchantLogo");
    const body = web.slice(at, at + 2200);
    expect(body).toMatch(/startsWith\("https:\/\/"\)/);
  });
});

describe("neither card takes its colours from a merchant", () => {
  it("keeps the PulsePay colourways on web", () => {
    const visual = web.slice(web.indexOf("function CardVisual"));
    const body = visual.slice(0, visual.indexOf("\n}\n"));
    expect(body).not.toMatch(/merchant/i);
  });

  it("web and mobile draw the card from the same two ramps", () => {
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
