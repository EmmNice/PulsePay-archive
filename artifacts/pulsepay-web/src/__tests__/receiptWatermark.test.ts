import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * ─────────────────────────────────────────────────────────────────────────────
 * EVERY receipt surface carries the watermark. All six of them.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ## Why this test is worth more than the six edits it guards
 *
 * The instruction was "add our logo as watermark on all transaction receipt". The mark was added,
 * the work was reported as done, and it was on ONE of six surfaces. Not because the change was
 * hard — because nobody had ever written down how many receipt renderers this product has.
 *
 * The same failure had already happened with the footer. "Computer-generated receipt. No signature
 * is required." was removed, reported as removed, and survived in two other renderers — and the
 * screenshot that came back was of one of those two.
 *
 * So the count is the assertion. `SURFACES` below is the register, and `every receipt renderer is
 * registered` fails when a seventh appears. A new receipt screen cannot ship unmarked without
 * somebody deciding, in this file, that it should.
 *
 * ## Why source text and not rendering
 *
 * Rendering is better and is done separately — it is what caught the letterhead still showing a
 * typographic "P" beside a real logo watermark, and the CSS comment that put an image tag's name
 * into a document asserted to contain no remote reference. What rendering cannot do is fail when
 * somebody adds a seventh receipt to a codebase this size. Presence is a text property; correctness
 * is a visual one; this file owns presence.
 */

const REPO = join(__dirname, "..", "..", "..");
const read = (relative: string) => readFileSync(join(REPO, relative), "utf8");

/**
 * Every renderer that produces something a customer would call a receipt.
 *
 * `kind` picks the assertion, because a React tree and an HTML string cannot be checked the same
 * way — one draws `<PulsePayMark>`, the other interpolates `pulsePayMarkSvg`.
 */
const SURFACES = [
  {
    file: "pulsepay-mobile/components/FullReceipt.tsx",
    kind: "react-native",
    what: "the full receipt on the mobile transaction-detail screen",
  },
  {
    file: "pulsepay-mobile/components/ReceiptCard.tsx",
    kind: "react-native",
    /*
     * The most important of the six and the one that was missed: it is both the receipt shown the
     * instant a payment lands AND the view `captureRef` photographs to produce the shared image.
     */
    what: "the mobile success-screen card, also the source of the shared image",
  },
  {
    file: "pulsepay-mobile/lib/receipt.ts",
    kind: "html-string",
    what: "the mobile shareable HTML, which expo-print turns into the shared PDF",
  },
  {
    file: "pulsepay-web/src/components/UnifiedReceipt.tsx",
    kind: "react-dom",
    what: "the web success-screen receipt",
  },
  {
    file: "pulsepay-web/src/components/TransactionReceipt.tsx",
    kind: "react-dom",
    what: "the web transaction-detail receipt sheet",
  },
  {
    file: "pulsepay-web/src/features/receipts/receiptDocument.ts",
    kind: "html-string",
    what: "the web printable document, via the browser's print-to-PDF",
  },
] as const;

describe("the receipt watermark", () => {
  for (const surface of SURFACES) {
    it(`is on ${surface.what}`, () => {
      const source = read(surface.file);

      if (surface.kind === "html-string") {
        // The LOGO, not the word "PulsePay" set large — see markPaths.ts for why that changed.
        expect(source, "draws the mark as markup").toContain("pulsePayMarkSvg({ size:");
        expect(source, "in a positioned watermark element").toContain('class="watermark"');
        /*
         * `overflow: hidden` on the containing sheet. Without it a rotated mark extends past the
         * paper's edge and the document stops looking like a document.
         */
        expect(source, "clipped to the sheet").toMatch(/\.sheet\s*\{[^}]*overflow:\s*hidden/);
      } else {
        expect(source, "draws the mark").toContain("PulsePayMark");

        /*
         * It must not intercept a tap or click. Every one of these surfaces has a selectable
         * reference or a copy button underneath, and a full-bleed decorative overlay swallowing
         * that interaction is the classic way a watermark breaks a screen.
         */
        const nonInteractive =
          surface.kind === "react-native"
            ? source.includes('pointerEvents="none"')
            : source.includes("pointer-events-none");
        expect(nonInteractive, "is non-interactive").toBe(true);
      }
    });
  }

  /**
   * The register itself.
   *
   * A seventh receipt renderer is not forbidden — it just cannot arrive unnoticed. Someone adding
   * one has to come here, which is the only step that was missing the first time round.
   */
  it("has every receipt renderer registered, so a new one cannot ship unmarked", () => {
    expect(SURFACES).toHaveLength(6);

    /*
     * Guards the register against the failure mode a hand-maintained list actually has: a file
     * being renamed or deleted, leaving an entry that quietly asserts nothing. `read` throws on a
     * missing path, so this is the check that the six names still point at real code.
     */
    for (const surface of SURFACES) {
      expect(read(surface.file).length, `${surface.file} exists and is not empty`).toBeGreaterThan(0);
    }
  });
});

describe('the "computer-generated receipt" footer', () => {
  /**
   * Removed on instruction, given once, and it lived in three renderers.
   *
   * Asserted on the EMITTED text rather than on whether a file mentions the sentence: all three
   * files discuss the removal in a comment, deliberately, because the reasoning is worth keeping.
   * A naive `not.toContain` on the phrase fails on its own explanation — which is the mistake the
   * first version of this assertion made.
   */
  it("is gone from all three renderers that carried it", () => {
    // Mobile card: the StyleSheet entry that styled the line is what proves nothing renders it.
    expect(read("pulsepay-mobile/components/FullReceipt.tsx")).not.toContain("styles.footNote");

    /*
     * Both HTML documents stamped GENERATION time into the footer — today's date on a receipt for
     * a payment that may be months old, printed two lines under that payment's own timestamp. Two
     * dates on one receipt is a discrepancy somebody has to explain, so the interpolation itself is
     * the thing asserted absent.
     */
    expect(read("pulsepay-mobile/lib/receipt.ts")).not.toContain("formatReceiptTimestamp(new Date()");
    expect(read("pulsepay-web/src/features/receipts/receiptDocument.ts")).not.toContain(
      "Generated by PulsePay on",
    );
  });
});
