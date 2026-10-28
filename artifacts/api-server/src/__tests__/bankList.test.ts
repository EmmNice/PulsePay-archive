import { describe, it, expect, beforeEach } from "vitest";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const { parseBankList, resetBanksCache, banksAreCached } = await import("../psb-waas.js");

beforeEach(() => resetBanksCache());

const WRAPPED = {
  bankList: [
    { bankName: "9 Payment Service Bank", bankCode: "120001", nibssBankCode: "120001" },
    { bankName: "Access Bank", bankCode: "000014" },
  ],
};

describe("parsing 9PSB's bank list", () => {
  it("reads the documented bankList wrapper", () => {
    expect(parseBankList(WRAPPED)).toEqual([
      { name: "9 Payment Service Bank", code: "120001", nibssBankCode: "120001" },
      { name: "Access Bank", code: "000014", nibssBankCode: undefined },
    ]);
  });

  it("also accepts a bare array, which the sandbox has returned", () => {
    expect(parseBankList([{ bankName: "GTBank", bankCode: "000013" }])).toHaveLength(1);
  });

  it("accepts the alternate name/code spellings", () => {
    expect(parseBankList([{ name: "Kuda", code: "090267" }])).toEqual([
      { name: "Kuda", code: "090267", nibssBankCode: undefined },
    ]);
  });

  it.each([
    ["null", null],
    ["undefined", undefined],
    ["a string", "no banks for you"],
    ["a number", 0],
    ["an object with no bankList", { message: "OK", data: {} }],
    ["a bankList that is not an array", { bankList: { "000014": "Access" } }],
    ["an empty wrapper", { bankList: [] }],
  ])("yields an empty list for %s rather than throwing", (_label, raw) => {
    expect(parseBankList(raw)).toEqual([]);
  });

  it("drops an entry with no code, which cannot be submitted", () => {
    expect(parseBankList({ bankList: [{ bankName: "Mystery Bank" }] })).toEqual([]);
  });

  it("drops an entry with no name, which would render a blank row", () => {
    expect(parseBankList({ bankList: [{ bankCode: "000014" }] })).toEqual([]);
  });

  it("keeps the good entries alongside the bad ones", () => {
    const banks = parseBankList({
      bankList: [
        { bankName: "Access Bank", bankCode: "000014" },
        { bankName: "", bankCode: "999999" },
        { bankName: "Zenith Bank", bankCode: "000015" },
      ],
    });
    expect(banks.map((b) => b.name)).toEqual(["Access Bank", "Zenith Bank"]);
  });
});

describe("the cache never holds an empty list", () => {
  it("starts empty", () => {
    expect(banksAreCached()).toBe(false);
  });

  it("is asserted at the source, because the write is conditional on length", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const src = fs.readFileSync(
      path.join(import.meta.dirname, "..", "psb-waas.ts"),
      "utf8",
    );
    const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const fn = codeOnly.slice(codeOnly.indexOf("export async function getBanks"));
    const body = fn.slice(0, fn.indexOf("\n}"));

    expect(body).toContain("if (banks.length === 0)");
    expect(body.indexOf("if (banks.length === 0)")).toBeLessThan(
      body.indexOf("banksCache = {"),
    );
    expect(body).toMatch(/if \(banks\.length === 0\) \{[\s\S]*?return banks;[\s\S]*?\}/);
  });

  it("makes the route report an empty list as an error, not as success", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const routes = fs.readFileSync(
      path.join(import.meta.dirname, "..", "routes", "routes.ts"),
      "utf8",
    );
    const codeOnly = routes
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    const handler = codeOnly.slice(
      codeOnly.indexOf('app.get("/api/transfers/banks"'),
      codeOnly.indexOf('app.get("/api/transfers/banks"') + 1200,
    );
    expect(handler).toContain("if (!banks.length)");
    expect(handler.indexOf("if (!banks.length)")).toBeLessThan(handler.indexOf("res.json(banks.map("));
  });
});
