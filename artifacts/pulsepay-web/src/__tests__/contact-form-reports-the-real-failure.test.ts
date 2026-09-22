/**
 * The "Get in touch" form has to say WHY it did not send.
 *
 * ## Why this was worth its own change
 *
 * Reported as "our get in touch submission form is failing", and the reason that was hard to act on
 * is the form itself: every possible failure produced one identical toast.
 *
 *   - `fetch` REJECTS only for a transport failure — no connection, DNS, or a cross-origin request
 *     the browser refused. The rejection is a `TypeError: Failed to fetch`, which `toUserMessage`
 *     correctly classifies as internal and replaces with a generic fallback.
 *   - `fetch` does NOT reject for 4xx or 5xx. Those were re-thrown as `new Error(data.message)` into
 *     the same catch.
 *
 * So a rate limit, a validation rejection, a server fault and never reaching the server at all were
 * indistinguishable — to the sender, and to anyone being asked to diagnose it from a screenshot.
 * The most likely real cause is the first of those: `publicSupportLimiter` allows five submissions
 * an hour per IP and answers 429 with a sentence explaining exactly that, and that sentence was
 * being discarded and replaced with "something went wrong on our side" — which is both untrue and
 * unactionable.
 *
 * These assertions are on the source, deliberately. The behaviour is a set of branches over
 * `res.status`, and what matters is that the branches exist and that the server's own words survive
 * the ones where it wrote them.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const SRC = resolve(import.meta.dirname, "..");
const contact = readFileSync(join(SRC, "pages", "Contact.tsx"), "utf8");

/** The submit handler alone, so a match cannot come from the JSX below it. */
const handler = contact.slice(
  contact.indexOf("async function handleSubmit"),
  contact.indexOf("return ("),
);

describe("a transport failure is reported as one", () => {
  it("wraps the fetch on its own", () => {
    // The two failures have different causes and different advice, so they cannot share a catch.
    expect(handler).toMatch(/try \{\s*res = await fetch\(/);
  });

  it("says the message was not sent, and that nothing was lost", () => {
    /*
     * The specific fear when a form fails: that it half-submitted, or that the typing is gone. The
     * form state is only cleared on success, so saying so is true — and it is what stops somebody
     * retyping a paragraph or submitting twice.
     */
    expect(handler).toContain("We could not reach PulsePay");
    expect(handler).toMatch(/has not been sent|nothing you typed has been lost/);
  });

  it("logs the underlying error, so support has something to work from", () => {
    expect(handler).toMatch(/console\.error\("\[Contact\] could not reach the API"/);
  });
});

describe("a rejected response keeps the server's own explanation", () => {
  it("branches on the status rather than throwing everything into one catch", () => {
    expect(handler).toContain("if (!res.ok)");
    expect(handler).toContain("res.status === 429");
  });

  it("passes a 4xx message through verbatim", () => {
    /*
     * A 429 explains that several messages have already arrived and asks the sender to wait. A 400
     * names the field that was rejected — which one is too long, or that the address was not
     * accepted. Both are written for a person and both were being thrown away.
     */
    expect(handler).toMatch(/res\.status < 500 && serverSaid/);
  });

  it("does not call a rate limit an error", () => {
    // Nothing went wrong. Titling it "Message not sent" with the limiter's sentence underneath is
    // the honest reading, and "Please wait a moment" is the instruction.
    expect(handler).toContain('"Please wait a moment"');
  });

  it("falls back to the support wording for a 5xx, which carries no useful sentence", () => {
    expect(handler).toMatch(/toUserMessage\([^)]*"support"\)/);
  });

  it("logs the status, which is the one thing needed to tell these apart", () => {
    expect(handler).toMatch(/submission rejected with \$\{res\.status\}/);
  });
});

describe("the fallback wording never implies the enquiry was half-filed", () => {
  it("uses the support context, not the generic one", () => {
    /*
     * `errors.ts` writes the `support` fallback specifically so a failure cannot suggest the case
     * itself was lost: somebody who thinks their complaint vanished files it again, and the queue
     * fills with duplicates of one question. The handler used `generic` in both places.
     */
    expect(handler).not.toMatch(/toUserMessage\([^)]*"generic"\)/);
  });

  it("keeps what the sender typed on every failure path", () => {
    // `setForm({...})` must appear exactly once, on the success path. Clearing the form on a
    // failure is how a rate limit turns into a lost message.
    expect(handler.match(/setForm\(\{/g) ?? []).toHaveLength(1);
    const clearAt = handler.indexOf('setForm({ name: "", email: ""');
    const successAt = handler.indexOf('"Message received"');
    expect(clearAt).toBeGreaterThan(successAt);
  });
});
