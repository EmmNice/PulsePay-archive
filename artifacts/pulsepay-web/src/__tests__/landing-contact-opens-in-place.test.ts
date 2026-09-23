/**
 * Pressing Contact on the landing page must open the section that is already on it.
 *
 * ## The defect
 *
 * `Home.tsx` carries a complete, working contact form in `<section id="contact">` — and nothing linked
 * to it. Every "Contact" control pointed at the `/contact` route, so the section could only be reached
 * by scrolling the entire page, and pressing Contact navigated away to a SECOND copy of the same form.
 *
 * Reported as "when I press contact us it doesn't act like a section opened", which is exactly right:
 * the behaviour was a page navigation, so that is what it felt like.
 *
 * ## Why only Contact
 *
 * The other four nav items stay as routes deliberately. `/features`, `/how-it-works`, `/security` and
 * `/faq` are fuller pages whose content is not on the landing page, so their landing sections are
 * summaries and navigating is the right move. Contact is the opposite: the thing you came to do is right
 * there, and sending somebody to a duplicate form to do it is a detour.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(__dirname, "..");
const HOME = readFileSync(join(SRC, "pages", "Home.tsx"), "utf8");
const CSS = readFileSync(join(SRC, "index.css"), "utf8");

/** Comments stripped, so a note explaining the rule cannot satisfy a test looking for the rule. */
const CODE = HOME.replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/^\s*\/\/.*$/gm, "");

describe("the landing page's contact section is reachable from its own navigation", () => {
  it("still has the section to open", () => {
    expect(CODE).toMatch(/<section id="contact"/);
  });

  it("links Contact to the anchor, not the route", () => {
    expect(CODE).toContain('href="#contact"');
  });

  it("does not send the landing nav to the duplicate /contact page", () => {
    /*
     * Scoped to the header and the mobile menu. The FOOTER may still link `/contact` — a footer link to
     * a full page is conventional, and somebody who has scrolled past the form has plainly not chosen
     * to use it.
     */
    const header = CODE.slice(CODE.indexOf("<nav"), CODE.indexOf("</AnimatePresence>"));
    expect(header).toContain('href="#contact"');
    expect(header).not.toContain('href="/contact"');
  });

  it("uses a plain anchor, because wouter's Link would treat the hash as a path", () => {
    /*
     * `<Link href="#contact">` pushes "#contact" as a ROUTE and scrolls nowhere — it would look like the
     * fix had been applied while the button did nothing at all.
     */
    expect(CODE).toMatch(/<a\s+href="#contact"/);
    expect(CODE).not.toMatch(/<Link[^>]*href="#contact"/);
  });

  it("offsets the scroll target by the sticky header's height", () => {
    /*
     * The header is `h-16` and sticky. Without `scroll-mt-16` the anchor puts the section heading
     * underneath it, so the customer lands on an untitled form — a jump that reads as broken rather
     * than as a section opening.
     */
    const section = CODE.slice(CODE.indexOf('<section id="contact"'));
    expect(section.slice(0, 200)).toContain("scroll-mt-16");
  });

  it("closes the mobile menu when the anchor is tapped", () => {
    /*
     * Otherwise the open menu covers the section it just scrolled to.
     *
     * Targeted by `data-testid` rather than by the first `#contact` occurrence — that one is the DESKTOP
     * nav, which has no menu to close, so a positional slice passed for the wrong element.
     */
    const mobile = CODE.slice(CODE.indexOf('data-testid="link-contact-section"') - 400);
    expect(mobile.slice(0, 500)).toContain("setMobileOpen(false)");
    expect(mobile.slice(0, 500)).toContain('href="#contact"');
  });

  it("scrolls smoothly, which is what makes it feel like a section and not a navigation", () => {
    expect(CSS).toMatch(/scroll-behavior:\s*smooth/);
  });

  it("still honours prefers-reduced-motion", () => {
    /*
     * Smooth scrolling is set globally on `html`, so the reduced-motion override has to stay — somebody
     * who asked for less motion must still get an instant jump.
     */
    const reduced = CSS.slice(CSS.indexOf("prefers-reduced-motion: reduce"));
    expect(reduced.slice(0, 400)).toMatch(/scroll-behavior:\s*auto\s*!important/);
  });
});

describe("neither contact form invents a person", () => {
  it("uses an instruction as the name placeholder on both surfaces", () => {
    /*
     * Both read a fabricated Nigerian full name — "Ada Okonkwo" here, "Ada Obi" on /contact. A
     * placeholder on a required field should say what to type; an invented name reads as sample data
     * left in by mistake, and one specific enough to belong to somebody invites the question of whose
     * it is.
     */
    const contact = readFileSync(join(SRC, "pages", "Contact.tsx"), "utf8");
    for (const [name, src] of [["Home", HOME], ["Contact", contact]] as const) {
      expect(src, `${name} name field`).toContain('placeholder="Your full name"');
    }
  });

  it("does not reintroduce an invented name in any customer-facing placeholder", () => {
    const contact = readFileSync(join(SRC, "pages", "Contact.tsx"), "utf8");
    for (const src of [CODE, contact.replace(/\{\/\*[\s\S]*?\*\/\}/g, "")]) {
      expect(src).not.toMatch(/placeholder="(Ada|Chidi|Emeka|Ngozi)\b/i);
    }
  });
});
