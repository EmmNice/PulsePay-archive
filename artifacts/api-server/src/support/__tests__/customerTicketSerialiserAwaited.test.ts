/**
 * Every customer-facing ticket response must AWAIT the serialiser.
 *
 * `toCustomerTicket` was synchronous when it was written and every call site returned its object
 * directly. It later became `async` — it resolves a transfer's live public reference — and five call
 * sites gained an `await` in that change. Three did not: the customer's ticket LIST, the
 * confirm-resolution response, and the reopen response.
 *
 * Nothing failed loudly. `res.json` of a pending promise is `{}`, and of an array of promises is
 * `[{},{},…]`, so the routes kept answering 200 with a payload containing no fields at all. On the
 * customer's "My feedback" screen every case rendered with a blank subject, an empty status pill,
 * "Updated Invalid Date", and — because `isOpenTicket(undefined)` is false — filed under Closed.
 * Typescript cannot catch it: `res.json` takes `any`, and a promise is a perfectly good `any`.
 *
 * So the guarantee is asserted over the source. A scan is crude, but it is the only thing that
 * notices a MISSING await, and this bug's whole character was that it was invisible everywhere else.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "..", "routes.ts"), "utf8");

/** Call sites, ignoring the declaration itself. */
function callSites(text: string): string[] {
  return text
    .split("\n")
    .map((line, i) => ({ line, n: i + 1 }))
    .filter(({ line }) => line.includes("toCustomerTicket(") && !/function toCustomerTicket/.test(line))
    .map(({ line, n }) => `${n}: ${line.trim()}`);
}

describe("the async customer ticket serialiser", () => {
  it("is declared async, which is why every call site has to await it", () => {
    // If it ever becomes sync again this whole file is obsolete rather than wrong — and that is a
    // deliberate signal to delete it, not to loosen it.
    expect(source).toMatch(/async function toCustomerTicket\(/);
  });

  it("is awaited at every call site", () => {
    /*
     * Two acceptable shapes: awaited directly, or awaited one level out through `Promise.all` for a
     * list. The second is why this is not simply "every line mentioning the function says await" —
     * `await Promise.all(tickets.map((t) => toCustomerTicket(t)))` is correct and would fail that.
     */
    const unawaited = callSites(source).filter(
      (site) =>
        !/await\s+toCustomerTicket\(/.test(site) &&
        !/await\s+Promise\.all\(.*toCustomerTicket\(/.test(site),
    );

    expect(
      unawaited,
      `These call sites serialise a Promise, so the customer receives {} with every field undefined:\n${unawaited.join("\n")}`,
    ).toEqual([]);
  });

  it("resolves the list with Promise.all rather than mapping the function by reference", () => {
    /*
     * Two separate hazards in one line. `.map(toCustomerTicket)` produces promises AND passes the
     * index and the array as extra arguments, so a serialiser that later grows a second parameter
     * would silently receive `1` for it.
     */
    expect(source).not.toMatch(/\.map\(toCustomerTicket\)/);
    expect(source).toMatch(/await Promise\.all\(\s*tickets\.map\(\(t\) => toCustomerTicket\(t\)\)\s*\)/);
  });
});
