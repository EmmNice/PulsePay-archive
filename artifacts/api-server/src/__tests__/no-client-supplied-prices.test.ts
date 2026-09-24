import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const SRC = path.join(__dirname, "..");

function read(relPath: string): string {
  return fs.readFileSync(path.join(SRC, relPath), "utf8").replace(/\r\n/g, "\n");
}

function code(relPath: string): string {
  return read(relPath)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

const routes = code("routes/routes.ts");
const sharedRoutes = code("shared-routes.ts");

function cableHandler(): string {
  const start = routes.indexOf("api.transactions.cable.path");
  expect(start, "the cable route should still be registered").toBeGreaterThan(-1);
  const next = routes.indexOf("app.post(", start + 10);
  return routes.slice(start, next > start ? next : start + 12000);
}

describe("cable is priced by the provider, never by the caller", () => {
  const handler = cableHandler();

  it("resolves the price from the provider, through the catalogue's vend resolver", () => {
    expect(handler).toContain("await resolveVend({");
    expect(handler).toContain("productPublicId: input.planName");
  });

  it("charges the catalogue figure", () => {
    expect(handler).toMatch(/const\s+amount\s*=\s*priced\.amount\s*;/);
  });

  it("never falls back to the client's figure", () => {
    const offenders = [
      /priced\s*\?\s*priced\.amount\s*:\s*client/,
      /const\s+amount\s*=\s*clientAmount/,
      /const\s+amount\s*=\s*parseFloat\(input\.amount\)/,
      /const\s+amount\s*=\s*Number\.parseFloat\(String\(input\.amount/,
    ].filter((re) => re.test(handler));

    expect(
      offenders.map(String),
      `The cable route can charge a price the client sent. resolveCataloguePrice returns null ` +
        `only when the provider is unreachable AND nothing is cached — a state in which ` +
        `GET /api/bills/catalogue answers 503, so the client's amount came from a stale bundle ` +
        `or a hardcoded list. Refuse instead; billerCatalogue.ts's own rule is that "a screen ` +
        `that says packages unavailable is honest; a screen quoting ₦9,000 for a ₦12,500 ` +
        `bouquet is not."`,
    ).toEqual([]);
  });

  it("refuses, and takes no money, when the price cannot be confirmed", () => {
    expect(handler).toMatch(/if\s*\(!vend\.ok\)/);
    expect(handler).toContain('vend.reason === "PRICE_UNAVAILABLE" ? 503 : 409');
    const refusal = handler.indexOf("if (!vend.ok)");
    const debit = handler.indexOf("debitWallet");
    expect(refusal).toBeGreaterThan(-1);
    expect(debit).toBeGreaterThan(refusal);
  });

  it("says no money was taken, for EVERY refusal reason", () => {
    const messages = read("billCatalogue/types.ts");
    const table = messages.slice(messages.indexOf("VEND_REFUSAL_MESSAGE"));
    const copy = table.slice(0, table.indexOf("};"));
    const sentences = [...copy.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!).filter((t) => t.length > 25);
    expect(sentences.length, "the refusal copy table could not be parsed").toBeGreaterThanOrEqual(8);
    for (const sentence of sentences) {
      expect(sentence.toLowerCase()).toMatch(/nothing has been charged|not taken any money/);
    }
  });

  it("still reports a client that quotes the wrong price", () => {
    expect(handler).toContain("cable_price_mismatch");
  });

  it("adds the convenience fee on top, per biller", () => {
    expect(handler).toMatch(/computeUtilityConvenienceFee\(\s*"cable"\s*,\s*input\.provider/);
    expect(handler).toMatch(/addKobo\(toKobo\(amount\),\s*toKobo\(cableConvFee\)\)/);
  });
});

describe("the wire contract says the client's amount is not authoritative", () => {
  function amountDeclaration(routePath: string): string {
    const at = sharedRoutes.indexOf(`'${routePath}'`);
    expect(at, `${routePath} should be declared in shared-routes.ts`).toBeGreaterThan(-1);
    const block = sharedRoutes.slice(at, at + 900);
    const amountAt = block.indexOf("amount:");
    expect(amountAt, `${routePath} should declare an amount field`).toBeGreaterThan(-1);
    return block.slice(amountAt, block.indexOf("\n", amountAt));
  }

  it("makes cable's amount optional, like data's", () => {
    expect(amountDeclaration("/api/cable/pay")).toContain(".optional()");
  });

  it("keeps data's amount optional and ignored", () => {
    expect(amountDeclaration("/api/data/topup")).toContain(".optional()");
  });

  it("keeps amount REQUIRED where the customer really does choose it", () => {
    expect(amountDeclaration("/api/airtime/topup")).not.toContain(".optional()");
    expect(amountDeclaration("/api/electricity/pay")).not.toContain(".optional()");
  });

  it("validates disco and cable provider as enums, not free strings", () => {
    expect(sharedRoutes).toMatch(/disco:\s*z\.enum\(DISCO_ID_TUPLE\)/);
    expect(sharedRoutes).toMatch(/provider:\s*z\.enum\(\['DSTV',\s*'GOTV',\s*'Startimes'\]\)/);
  });
});

describe("no committed plan or price list has come back", () => {
  const CLIENT_FILES = [
    "../../pulsepay-mobile/app/cable.tsx",
    "../../pulsepay-mobile/app/data-plans.tsx",
    "../../pulsepay-mobile/app/airtime.tsx",
    "../../pulsepay-mobile/app/electricity.tsx",
    "../../pulsepay-web/src/pages/CableTV.tsx",
    "../../pulsepay-web/src/pages/DataTopup.tsx",
  ] as const;

  it.each(CLIENT_FILES)("%s declares no plan or package price list", (relPath) => {
    const source = code(relPath);
    const offenders = [
      /const\s+(?:DATA_)?PLANS\s*[:=]/,
      /const\s+CABLE_PLANS\s*[:=]/,
      /const\s+(?:\w+_)?PACKAGES\s*[:=]/,
      /const\s+\w*BUNDLES\s*[:=]/,
    ].filter((re) => re.test(source));

    expect(
      offenders.map(String),
      `${relPath} declares a plan or package list. Prices come from ` +
        `GET /api/bills/catalogue (cable, electricity) and the provider's data-plan catalogue ` +
        `keyed by phone number. A committed list disagrees with the provider the day a price ` +
        `changes, and the customer finds out on their receipt.`,
    ).toEqual([]);
  });

  it("keeps the quick-amount presets, which are not prices", () => {
    const airtime = code("../../pulsepay-mobile/app/airtime.tsx");
    expect(airtime).toMatch(/QUICK_AMOUNTS\s*=\s*\[/);
  });
});

describe("data is priced from the provider catalogue for that number", () => {
  it("resolves the plan server-side", () => {
    expect(routes).toMatch(/resolveDataPlan\(/);
  });

  it("gets the catalogue from the provider rather than a constant", () => {
    const dataPlans = code("dataPlans.ts");
    expect(dataPlans).toMatch(/psbVas\.getDataPlans\(/);
  });
});
