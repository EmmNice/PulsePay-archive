import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { DEFAULT_AIRTIME_CODES } = await import("../flutterwave-bills.js");

const SRC = readFileSync(join(import.meta.dirname, "..", "flutterwave-bills.ts"), "utf8");
const codeOnly = SRC.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, " ").replace(/^[ \t]*\/\/.*$/gm, " ");

describe("airtime needs no configuration to vend on Flutterwave", () => {
  it("has built-in codes for all four Nigerian networks, matching the enum the client sends", () => {
    expect(DEFAULT_AIRTIME_CODES.MTN).toBe("BIL099:AT099");
    expect(DEFAULT_AIRTIME_CODES.GLO).toBe("BIL102:AT102");
    expect(DEFAULT_AIRTIME_CODES.AIRTEL).toBe("BIL100:AT100");
    expect(DEFAULT_AIRTIME_CODES["9MOBILE"]).toBe("BIL103:AT103");
  });

  it("every built-in code is a valid biller:item pair", () => {
    for (const [network, code] of Object.entries(DEFAULT_AIRTIME_CODES)) {
      expect(code, network).toMatch(/^BIL\d+:AT\d+$/);
    }
  });

  it("the resolver falls back to the built-in codes for airtime, case-insensitively", () => {
    expect(codeOnly).toMatch(/kind === "airtime"/);
    expect(codeOnly).toMatch(/DEFAULT_AIRTIME_CODES\[productKey\.trim\(\)\.toUpperCase\(\)\]/);
    expect(codeOnly.indexOf("map[kind]?.[productKey]")).toBeLessThan(
      codeOnly.indexOf("DEFAULT_AIRTIME_CODES[productKey"),
    );
  });
});
