import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(__dirname, "..");
const HOME = readFileSync(join(SRC, "pages", "Home.tsx"), "utf8");
const CSS = readFileSync(join(SRC, "index.css"), "utf8");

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
    const header = CODE.slice(CODE.indexOf("<nav"), CODE.indexOf("</AnimatePresence>"));
    expect(header).toContain('href="#contact"');
    expect(header).not.toContain('href="/contact"');
  });

  it("uses a plain anchor, because wouter's Link would treat the hash as a path", () => {
    expect(CODE).toMatch(/<a\s+href="#contact"/);
    expect(CODE).not.toMatch(/<Link[^>]*href="#contact"/);
  });

  it("offsets the scroll target by the sticky header's height", () => {
    const section = CODE.slice(CODE.indexOf('<section id="contact"'));
    expect(section.slice(0, 200)).toContain("scroll-mt-16");
  });

  it("closes the mobile menu when the anchor is tapped", () => {
    const mobile = CODE.slice(CODE.indexOf('data-testid="link-contact-section"') - 400);
    expect(mobile.slice(0, 500)).toContain("setMobileOpen(false)");
    expect(mobile.slice(0, 500)).toContain('href="#contact"');
  });

  it("scrolls smoothly, which is what makes it feel like a section and not a navigation", () => {
    expect(CSS).toMatch(/scroll-behavior:\s*smooth/);
  });

  it("still honours prefers-reduced-motion", () => {
    const reduced = CSS.slice(CSS.indexOf("prefers-reduced-motion: reduce"));
    expect(reduced.slice(0, 400)).toMatch(/scroll-behavior:\s*auto\s*!important/);
  });
});

describe("neither contact form invents a person", () => {
  it("uses an instruction as the name placeholder on the contact form", () => {
    const contact = readFileSync(join(SRC, "pages", "Contact.tsx"), "utf8");
    expect(contact).toContain('placeholder="Your full name"');
  });

  it("keeps the form off the landing page, which links to it instead", () => {
    expect(CODE).not.toMatch(/<form\b/);
    expect(CODE).toContain('href="/contact"');
  });

  it("does not reintroduce an invented name in any customer-facing placeholder", () => {
    const contact = readFileSync(join(SRC, "pages", "Contact.tsx"), "utf8");
    for (const src of [CODE, contact.replace(/\{\/\*[\s\S]*?\*\/\}/g, "")]) {
      expect(src).not.toMatch(/placeholder="(Ada|Chidi|Emeka|Ngozi)\b/i);
    }
  });
});
