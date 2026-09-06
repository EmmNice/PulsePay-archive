/**
 * No email sends the abandoned brand, and no email is unbranded.
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS EXISTS
 *
 * The palette in email.ts carries this comment: the file "previously carried the old blue
 * #0052FF in fourteen separate places, and every transactional email PulsePay sent was still
 * on an identity the product had abandoned". That was cleaned up.
 *
 * Indigo `#4F46E5` then survived in six more places — four of them inside email.ts itself,
 * plus the device-verification OTP (customer-facing, purple masthead, a different wordmark)
 * and a dispute notification sent as a bare `<div>` with an indigo `<h2>PulsePay</h2>`. So
 * the same drift happened twice, and the second time nothing caught it, because a wrong
 * colour is not a failing test.
 *
 * A grep is a blunt instrument, and it is the right one here: the defect is literally "a hex
 * that should not be in this codebase is in this codebase", and no amount of rendering tests
 * would have found it.
 */

import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";
import { EMAIL_BRAND } from "../../email.js";

const SRC = join(import.meta.dirname, "../..");

/** Palettes the product has moved off. Any occurrence is drift, not a design choice. */
const RETIRED_COLOURS = [
  // The original blue.
  "#0052FF",
  // The indigo/violet set that replaced it and was itself replaced by coral.
  "#4F46E5",
  "#7C3AED",
  "#818CF8",
  "#6366F1",
  "#EEF2FF",
  "#F5F3FF",
  "#DDD6FE",
  "#C7D2FE",
];

/**
 * Files allowed to mention a retired colour, and why.
 *
 * `email.ts` and this file both name them in prose — the comment that records the history is
 * the reason anybody understands why the check exists, and deleting it to satisfy a grep
 * would be the wrong trade.
 */
const PROSE_ONLY = ["email.ts", "email/__tests__/brand-consistency.test.ts"];

function tsFiles(dir = SRC, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry === "node_modules" || entry === "dist") continue;
      tsFiles(full, acc);
      continue;
    }
    if (entry.endsWith(".ts") && !entry.endsWith(".d.ts")) acc.push(full);
  }
  return acc;
}

/** Occurrences inside a CSS value, i.e. actually painting something. */
function styledOccurrences(source: string, colour: string): number {
  const hex = colour.replace("#", "");
  // `color:#4f46e5`, `background:#4F46E5`, `linear-gradient(...,#4f46e5,...)` — a hex
  // preceded by a colon, comma or opening paren is being used, not discussed.
  const used = new RegExp(`[:,(]\\s*#${hex}\\b`, "gi");
  return (source.match(used) ?? []).length;
}

describe("retired brand colours are gone", () => {
  const files = tsFiles();

  it("scans a plausible number of files, so a broken walk cannot pass vacuously", () => {
    expect(files.length).toBeGreaterThan(100);
  });

  for (const colour of RETIRED_COLOURS) {
    it(`nothing paints with ${colour}`, () => {
      const offenders: string[] = [];
      for (const file of files) {
        const rel = relative(SRC, file);
        if (PROSE_ONLY.includes(rel)) continue;
        const count = styledOccurrences(readFileSync(file, "utf8"), colour);
        if (count > 0) offenders.push(`${rel} (${count}×)`);
      }
      expect(
        offenders,
        `${colour} belongs to a brand identity the product has abandoned. Use EMAIL_BRAND ` +
          `from src/email.ts instead:\n${offenders.map((o) => `  · ${o}`).join("\n")}`,
      ).toEqual([]);
    });
  }
});

describe("the palette is importable", () => {
  it("exports the brand so no module has to write its own hexes", () => {
    /*
     * The structural fix behind the grep above. Both drifts happened in modules that could
     * not import the palette — `device-auth.ts` wrote its own purple masthead because there
     * was nothing to import. A private palette guarantees a future retheme misses something.
     */
    expect(EMAIL_BRAND.coral).toBe("#D86552");
    expect(EMAIL_BRAND.coralInk).toBeTruthy();
    expect(EMAIL_BRAND.ink).toBeTruthy();
    expect(EMAIL_BRAND.surface).toBeTruthy();
    expect(EMAIL_BRAND.line).toBeTruthy();
  });

  it("keeps the coral in step with the web app's --primary", () => {
    /*
     * The palette's own comment says it MUST stay in step with artifacts/pulsepay-web's
     * index.css. Asserted rather than trusted: an email that does not match the app it links
     * to reads as a forgery, which is the whole reason branding matters on transactional mail.
     */
    const css = readFileSync(
      join(SRC, "../../pulsepay-web/src/index.css"),
      "utf8",
    );
    expect(css.toLowerCase()).toContain(EMAIL_BRAND.coral.toLowerCase());
  });
});

describe("no customer-facing email is sent unbranded", () => {
  it("routes ad-hoc notices through the brand shell", () => {
    /*
     * `emailUser` is the helper nine call sites use for one-off notices — the NSF ladder that
     * ends in a card being terminated, the Tier 2 KYC decision, two business-verification
     * decisions, and the device-compromise notice. Every one passed a bare `<p>` fragment, so
     * every one sent unstyled HTML with no masthead and no support link.
     *
     * An unstyled email saying "your account is locked, sign in again" is indistinguishable
     * from phishing, so the customer most needing to act on it is the one most right to
     * ignore it. Pinned at the helper because that is where the fix is: wrapping at the choke
     * point cannot be forgotten by the tenth caller.
     */
    const routes = readFileSync(join(SRC, "routes/routes.ts"), "utf8");
    const helper = routes.slice(
      routes.indexOf("async function emailUser("),
      routes.indexOf("async function emailUser(") + 2600,
    );
    expect(helper).toContain("brandedNoticeEmailHtml");
    expect(helper.indexOf("brandedNoticeEmailHtml")).toBeLessThan(helper.indexOf("sendEmail("));
  });
});
