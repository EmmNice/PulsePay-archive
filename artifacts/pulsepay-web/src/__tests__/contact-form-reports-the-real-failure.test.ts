import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const SRC = resolve(import.meta.dirname, "..");
const read = (...parts: string[]) => readFileSync(join(SRC, ...parts), "utf8");

const shared = read("features", "support", "publicEnquiry.ts");
const home = read("pages", "Home.tsx");
const contact = read("pages", "Contact.tsx");

describe("the dead endpoint is gone from every client", () => {
  it("nothing posts to /api/support/public-ticket", () => {
    for (const [name, code] of [["Home.tsx", home], ["Contact.tsx", contact], ["publicEnquiry.ts", shared]] as const) {
      const withoutComments = code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      expect(withoutComments, name).not.toContain("public-ticket");
    }
  });

  it("only the shared module names the URL at all", () => {
    expect(shared).toContain("/api/support/contact");
    for (const [name, code] of [["Home.tsx", home], ["Contact.tsx", contact]] as const) {
      const body = code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      expect(body, name).not.toContain("/api/support/contact");
      expect(body, name).not.toMatch(/fetch\(/);
    }
  });

  it("both forms go through submitPublicEnquiry", () => {
    for (const [name, code] of [["Home.tsx", home], ["Contact.tsx", contact]] as const) {
      expect(code, name).toContain("submitPublicEnquiry(");
      expect(code, name).toContain("enquiryReceivedMessage(");
    }
  });
});

describe("the payload is what the endpoint actually accepts", () => {
  it("sends a name, which the landing form never did", () => {
    expect(shared).toMatch(/name: input\.name/);
    expect(home).toContain('id="contact-name"');
    expect(home).toMatch(/!contactForm\.name/);
  });

  it("sends taxonomy ids, not colour names", () => {
    expect(shared).toMatch(/category: selected\.category/);
    expect(shared).toMatch(/issueType: selected\.issueType/);
    for (const dead of ['"info"', '"warning"', '"alert"']) {
      expect(shared, dead).not.toContain(`value: ${dead}`);
    }
  });

  it("keeps presentation out of the shared taxonomy", () => {
    expect(shared).not.toContain("bg-info-surface");
    expect(home).toContain("TYPE_STYLES");
    expect(contact).toContain("TYPE_STYLES");
  });
});

describe("a transport failure is reported as one", () => {
  it("wraps the fetch on its own", () => {
    expect(shared).toMatch(/try \{\s*res = await fetch\(/);
  });

  it("says the message was not sent, and that nothing was lost", () => {
    expect(shared).toContain("We could not reach PulsePay");
    expect(shared).toMatch(/has not been sent|nothing you typed has been lost/);
  });

  it("logs the underlying error, so support has something to work from", () => {
    expect(shared).toMatch(/console\.error\("\[PublicEnquiry\] could not reach the API"/);
  });
});

describe("a rejected response keeps the server's own explanation", () => {
  it("branches on the status rather than throwing everything into one catch", () => {
    expect(shared).toContain("if (!res.ok)");
    expect(shared).toContain("res.status === 429");
  });

  it("passes a 4xx message through verbatim", () => {
    expect(shared).toMatch(/res\.status < 500 && serverSaid/);
  });

  it("does not call a rate limit an error", () => {
    expect(shared).toContain('"Please wait a moment"');
  });

  it("falls back to the support wording for a 5xx, which carries no useful sentence", () => {
    expect(shared).toMatch(/toUserMessage\([\s\S]*?"support"\)/);
  });

  it("logs the status, which is the one thing needed to tell these apart", () => {
    expect(shared).toMatch(/submission rejected with \$\{res\.status\}/);
  });

  it("never uses the generic fallback, which would imply the case was half-filed", () => {
    expect(shared).not.toMatch(/toUserMessage\([^)]*"generic"\)/);
  });
});

describe("what the sender typed survives a failure", () => {
  it.each([
    ["Home.tsx", home, 'setContactForm({ name: "", email: ""'],
    ["Contact.tsx", contact, 'setForm({ name: "", email: ""'],
  ])("%s clears the form only after success", (_name, code, clearCall) => {
    const clearAt = code.indexOf(clearCall);
    const successAt = code.indexOf('"Message received"');
    expect(clearAt).toBeGreaterThan(-1);
    expect(successAt).toBeGreaterThan(-1);
    expect(clearAt).toBeGreaterThan(successAt);
  });
});
