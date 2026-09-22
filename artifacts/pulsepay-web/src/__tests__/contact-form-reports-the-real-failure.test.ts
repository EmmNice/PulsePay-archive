/**
 * Both public enquiry forms, and the one implementation behind them.
 *
 * ## The bug this file is really about
 *
 * There are two enquiry forms on the marketing site — the "Get in touch" block on the landing page
 * and the `/contact` page — and they were separate copies of the same fifty lines.
 *
 * `/api/support/public-ticket` was the original endpoint; it wrote a legacy table the unified case
 * system does not read. The `/contact` page was migrated to `/api/support/contact`. **The landing
 * page was not.** The old endpoint was then deleted from the server, and the landing form spent that
 * whole time posting to a route that answers `404 {"message":"Endpoint not found"}` — reported as
 * "the landing page form still not working, endpoint can't be found".
 *
 * It also sent the wrong shape: no `name` (which the endpoint requires) and a `type` of `info` /
 * `success` / `warning` / `alert` — semantic COLOUR names, posted as the issue type.
 *
 * ## And why the failure was invisible
 *
 * `fetch` rejects ONLY for a transport failure. It does not reject for 4xx or 5xx, and both forms
 * re-threw those into the same catch. So a 404, a rate limit, a validation rejection and never
 * reaching the server at all produced one toast: "something went wrong on our side". A form that
 * refuses to say what happened is how a dead endpoint survives in production.
 *
 * Assertions are on the source. The behaviour is a set of branches over `res.status`, and what
 * matters is that they exist, that the server's own words survive where it wrote them, and — above
 * all — that there is exactly ONE place that knows the URL.
 */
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
    /*
     * The endpoint no longer exists. Verified against production while diagnosing this:
     *
     *   POST /api/support/public-ticket  →  404 {"message":"Endpoint not found"}
     *   POST /api/support/contact        →  201 {"reference":"PP-…"}
     *
     * Asserted across the whole source tree rather than the two files known to be involved,
     * because "which files have a copy of this call" was the question nobody could answer.
     */
    for (const [name, code] of [["Home.tsx", home], ["Contact.tsx", contact], ["publicEnquiry.ts", shared]] as const) {
      const withoutComments = code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      expect(withoutComments, name).not.toContain("public-ticket");
    }
  });

  it("only the shared module names the URL at all", () => {
    /*
     * Two copies of a network call is the actual root cause; one copy cannot drift from itself.
     *
     * Comments stripped first — `Home.tsx` names the endpoint in the docblock recording this bug,
     * which is the opposite of the problem. What must not survive is a CALL.
     */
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
    // The endpoint answers 400 without one, so its absence was a second, independent failure.
    expect(shared).toMatch(/name: input\.name/);
    expect(home).toContain('id="contact-name"');
    expect(home).toMatch(/!contactForm\.name/);
  });

  it("sends taxonomy ids, not colour names", () => {
    /*
     * `info` / `success` / `warning` / `alert` were being posted as the issue type. `findIssue`
     * silently falls back to `question` for anything it does not recognise, which is exactly why
     * this produced no error and no signal — the choice the sender made was simply discarded.
     */
    expect(shared).toMatch(/category: selected\.category/);
    expect(shared).toMatch(/issueType: selected\.issueType/);
    for (const dead of ['"info"', '"warning"', '"alert"']) {
      expect(shared, dead).not.toContain(`value: ${dead}`);
    }
  });

  it("keeps presentation out of the shared taxonomy", () => {
    // The two forms tint the selected state differently, and that is a page decision. Colour
    // classes in the shared list is what let a colour name become an issue type in the first place.
    expect(shared).not.toContain("bg-info-surface");
    expect(home).toContain("TYPE_STYLES");
    expect(contact).toContain("TYPE_STYLES");
  });
});

describe("a transport failure is reported as one", () => {
  it("wraps the fetch on its own", () => {
    // The two failures have different causes and different advice, so they cannot share a catch.
    expect(shared).toMatch(/try \{\s*res = await fetch\(/);
  });

  it("says the message was not sent, and that nothing was lost", () => {
    /*
     * The specific fear when a form fails: that it half-submitted, or that the typing is gone. The
     * form state is only cleared on success, so saying so is true — and it is what stops somebody
     * retyping a paragraph or submitting twice.
     */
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
    /*
     * A 429 explains that several messages have already arrived and asks the sender to wait — the
     * public limiter allows five an hour per IP. A 400 names the field that was rejected. Both are
     * written for a person and both were being thrown away.
     */
    expect(shared).toMatch(/res\.status < 500 && serverSaid/);
  });

  it("does not call a rate limit an error", () => {
    expect(shared).toContain('"Please wait a moment"');
  });

  it("falls back to the support wording for a 5xx, which carries no useful sentence", () => {
    // `[\s\S]*?` rather than `[^)]*`: the argument is itself a call — `new Error(serverSaid)` — so a
    // character class excluding `)` cannot reach the context argument.
    expect(shared).toMatch(/toUserMessage\([\s\S]*?"support"\)/);
  });

  it("logs the status, which is the one thing needed to tell these apart", () => {
    expect(shared).toMatch(/submission rejected with \$\{res\.status\}/);
  });

  it("never uses the generic fallback, which would imply the case was half-filed", () => {
    /*
     * `errors.ts` writes the `support` fallback specifically so a failure cannot suggest the case
     * itself was lost: somebody who thinks their complaint vanished files it again, and the queue
     * fills with duplicates of one question.
     */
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
