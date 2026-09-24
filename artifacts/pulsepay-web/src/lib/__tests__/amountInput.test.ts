import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

import {
  canonicalAmountLabel,
  groupAmountInput,
  parseAmountInput,
  sanitiseAmountInput,
} from "../amountInput";

describe("grouping as the digits arrive", () => {
  it.each([
    ["2", "2"],
    ["20", "20"],
    ["200", "200"],
    ["2000", "2,000"],
    ["20000", "20,000"],
    ["200000", "200,000"],
    ["2000000", "2,000,000"],
    ["20000000", "20,000,000"],
  ])("%s displays as %s", (clean, expected) => {
    expect(groupAmountInput(clean)).toBe(expected);
  });

  it("leaves an empty value empty rather than showing a zero", () => {
    expect(groupAmountInput("")).toBe("");
    expect(groupAmountInput(null)).toBe("");
    expect(groupAmountInput(undefined)).toBe("");
  });
});

describe("what is mid-typing survives", () => {
  it("keeps a trailing decimal point", () => {
    expect(groupAmountInput("100000.")).toBe("100,000.");
  });

  it("keeps a single decimal digit without padding it", () => {
    expect(groupAmountInput("100000.5")).toBe("100,000.5");
  });

  it("keeps a lone leading zero, so a sub-naira amount is reachable", () => {
    expect(sanitiseAmountInput("0")).toBe("0");
    expect(sanitiseAmountInput("0.")).toBe("0.");
    expect(sanitiseAmountInput("0.5")).toBe("0.5");
  });
});

describe("pasting a formatted figure", () => {
  it("reads a pasted naira string correctly", () => {
    expect(sanitiseAmountInput("₦20,000.00")).toBe("20000.00");
    expect(parseAmountInput("₦20,000.00")).toBe(20_000);
  });

  it.each([
    ["NGN 20,000", 20_000],
    ["20 000", 20_000],
    ["  20,000.50  ", 20_000.5],
    ["₦1,500,000.00", 1_500_000],
  ])("reads %s as %d", (pasted, expected) => {
    expect(parseAmountInput(pasted)).toBe(expected);
  });

  it("treats a second dot as a typo rather than discarding the entry", () => {
    expect(sanitiseAmountInput("1.2.3")).toBe("1.23");
  });

  it("strips leading zeros from a pasted value", () => {
    expect(sanitiseAmountInput("007")).toBe("7");
  });

  it("caps at two decimals, because kobo is the smallest unit", () => {
    expect(sanitiseAmountInput("100.999")).toBe("100.99");
  });
});

describe("the value handed to the API", () => {
  it("is null, not zero, when nothing usable is typed", () => {
    for (const input of ["", ".", "0", "0.00", "abc", null, undefined]) {
      expect(parseAmountInput(input as string)).toBeNull();
    }
  });

  it("is a clean number for a real amount", () => {
    expect(parseAmountInput("20,000")).toBe(20_000);
    expect(parseAmountInput("20000.50")).toBe(20_000.5);
  });

  it("rejects a negative, which the field cannot produce but a paste can", () => {
    expect(parseAmountInput("-500")).toBe(500);
  });
});

describe("the canonical confirmation label", () => {
  it("is always two decimals, because it is the settled figure", () => {
    expect(canonicalAmountLabel("20000")).toBe("₦20,000.00");
    expect(canonicalAmountLabel("20000.5")).toBe("₦20,000.50");
  });

  it("is null when there is no amount, so nothing renders", () => {
    expect(canonicalAmountLabel("")).toBeNull();
    expect(canonicalAmountLabel("0")).toBeNull();
  });
});

describe("web and mobile do not drift", () => {
  function exportedBodies(absPath: string): string {
    return fs
      .readFileSync(absPath, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  const WEB = path.join(__dirname, "..", "amountInput.ts");
  const MOBILE = path.join(
    __dirname,
    "..",
    "..",
    "..",
    "..",
    "pulsepay-mobile",
    "lib",
    "amountInput.ts",
  );

  it("finds both files", () => {
    expect(fs.existsSync(WEB)).toBe(true);
    expect(fs.existsSync(MOBILE)).toBe(true);
  });

  it.each(["sanitiseAmountInput", "groupAmountInput", "parseAmountInput", "canonicalAmountLabel"])(
    "%s has the same body on both platforms",
    (fnName) => {
      const bodyOf = (source: string) => {
        const at = source.indexOf(`export function ${fnName}`);
        expect(at, `${fnName} should be exported`).toBeGreaterThan(-1);
        const nextExport = source.indexOf("export function ", at + 1);
        return source.slice(at, nextExport === -1 ? undefined : nextExport);
      };

      expect(
        bodyOf(exportedBodies(WEB)),
        `${fnName} differs between web and mobile. The same customer's ₦20,000 must look ` +
          `identical on both platforms, and an admin adjusting a ledger is reading a figure ` +
          `that customer sees in the app. Change both, in the same commit.`,
      ).toBe(bodyOf(exportedBodies(MOBILE)));
    },
  );
});
