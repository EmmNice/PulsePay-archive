import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "..", "routes.ts"), "utf8");

function callSites(text: string): string[] {
  return text
    .split("\n")
    .map((line, i) => ({ line, n: i + 1 }))
    .filter(({ line }) => line.includes("toCustomerTicket(") && !/function toCustomerTicket/.test(line))
    .map(({ line, n }) => `${n}: ${line.trim()}`);
}

describe("the async customer ticket serialiser", () => {
  it("is declared async, which is why every call site has to await it", () => {
    expect(source).toMatch(/async function toCustomerTicket\(/);
  });

  it("is awaited at every call site", () => {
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
    expect(source).not.toMatch(/\.map\(toCustomerTicket\)/);
    expect(source).toMatch(/await Promise\.all\(\s*tickets\.map\(\(t\) => toCustomerTicket\(t\)\)\s*\)/);
  });
});
