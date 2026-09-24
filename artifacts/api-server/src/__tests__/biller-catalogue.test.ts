import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DISCO_IDS } from "@workspace/nigeria";

process.env.DATABASE_URL ??= "postgres://unused:unused@127.0.0.1:5432/unused";

const {
  billerIdFromCatalogue,
  clientBillerId,
  packagesFromFields,
  resetCatalogueCache,
  slugifyPlanName,
} = await import("../billerCatalogue.js");

const SRC = join(import.meta.dirname, "..");

beforeEach(() => resetCatalogueCache());

describe("parsing a provider field list into packages", () => {
  const cableFields = [
    { fieldName: "customerId", fieldDescription: "Enter Smartcard number", validation: "Y" as const },
    {
      fieldName: "packageId",
      fieldDescription: "Select package",
      validation: "Y" as const,
      isSelectData: "Y" as const,
      items: [
        { itemId: "CB101", itemName: "DSTV Compact", amount: "12500" },
        { itemId: "CB102", itemName: "DSTV Padi", amount: "2150" },
        { itemId: "CB103", itemName: "DSTV Premium", amount: "29500" },
      ],
    },
  ];

  it("reads the packages and their prices", () => {
    const { packages } = packagesFromFields(cableFields);
    expect(packages).toHaveLength(3);
    expect(packages.map((p) => p.amount)).toEqual([2150, 12500, 29500]);
  });

  it("sorts by price, because providers return an arbitrary order", () => {
    const { packages } = packagesFromFields(cableFields);
    expect(packages.map((p) => p.label)).toEqual(["DSTV Padi", "DSTV Compact", "DSTV Premium"]);
  });

  it("keeps the provider's own label and item id", () => {
    const { packages } = packagesFromFields(cableFields);
    expect(packages[0]).toMatchObject({ itemId: "CB102", label: "DSTV Padi", planName: "dstv-padi" });
  });

  it("finds the customer identifier field", () => {
    expect(packagesFromFields(cableFields).customerIdField).toBe("customerId");
  });

  it("treats a biller with no priced items as amount-entered", () => {
    const electricityFields = [
      { fieldName: "customerId", fieldDescription: "Enter Meter number", validation: "Y" as const },
      {
        fieldName: "meterType",
        fieldDescription: "Select type",
        validation: "Y" as const,
        isSelectData: "Y" as const,
        items: [
          { itemId: "VT01", itemName: "PREPAID" },
          { itemId: "VT02", itemName: "POSTPAID" },
        ],
      },
    ];
    const parsed = packagesFromFields(electricityFields);
    expect(parsed.packages).toEqual([]);
    expect(parsed.amountIsUserEntered).toBe(true);
  });

  it("skips an item with no amount rather than pricing it at zero", () => {
    const mixed = [
      {
        fieldName: "packageId",
        fieldDescription: "Select",
        validation: "Y" as const,
        isSelectData: "Y" as const,
        items: [
          { itemId: "A", itemName: "Real package", amount: "1000" },
          { itemId: "B", itemName: "A category" },
          { itemId: "C", itemName: "Blank amount", amount: "" },
          { itemId: "D", itemName: "Zero", amount: "0" },
          { itemId: "E", itemName: "Nonsense", amount: "not-a-number" },
        ],
      },
    ];
    const { packages } = packagesFromFields(mixed);
    expect(packages).toHaveLength(1);
    expect(packages[0].label).toBe("Real package");
  });

  it("skips an item with no name", () => {
    const { packages } = packagesFromFields([
      {
        fieldName: "p",
        fieldDescription: "d",
        validation: "Y" as const,
        isSelectData: "Y" as const,
        items: [{ itemId: "A", itemName: "   ", amount: "500" }],
      },
    ]);
    expect(packages).toEqual([]);
  });

  it("survives a field list with no select field at all", () => {
    const parsed = packagesFromFields([
      { fieldName: "customerId", fieldDescription: "d", validation: "Y" as const },
    ]);
    expect(parsed.packages).toEqual([]);
    expect(parsed.amountIsUserEntered).toBe(true);
  });

  it("survives an empty field list without throwing", () => {
    expect(() => packagesFromFields([])).not.toThrow();
  });
});

describe("mapping provider biller names to the ids the clients already use", () => {
  it("recognises the three cable billers however they are spelled", () => {
    expect(clientBillerId("cable", "DSTV Subscription")).toBe("DSTV");
    expect(clientBillerId("cable", "dstv")).toBe("DSTV");
    expect(clientBillerId("cable", "MultiChoice DSTV")).toBe("DSTV");
    expect(clientBillerId("cable", "GOtv Payment")).toBe("GOTV");
    expect(clientBillerId("cable", "StarTimes")).toBe("Startimes");
    expect(clientBillerId("cable", "Star Times Nigeria")).toBe("Startimes");
  });

  it("recognises discos by name or abbreviation", () => {
    expect(clientBillerId("electricity", "Ikeja Electric")).toBe("IKEJA");
    expect(clientBillerId("electricity", "EKEDC - Eko")).toBe("EKO");
    expect(clientBillerId("electricity", "Abuja Electricity Distribution")).toBe("AEDC");
    expect(clientBillerId("electricity", "PHED")).toBe("PHED");
    expect(clientBillerId("electricity", "Ibadan Electricity (IBEDC)")).toBe("IBEDC");
  });

  it("never resolves one disco's abbreviation to a DIFFERENT disco", () => {
    const abbreviations = [
      ["IKEJA", "IKEJA"], ["IKEDC", "IKEJA"],
      ["EKO", "EKO"], ["EKEDC", "EKO"],
      ["AEDC", "AEDC"], ["PHED", "PHED"], ["KEDCO", "KANO"], ["EEDC", "ENUGU"],
      ["IBEDC", "IBEDC"], ["IEDC", "IBEDC"],
      ["BEDC", "BEDC"],
      ["JEDC", null], ["KAEDCO", null], ["KEDC", null], ["YEDC", null],
    ] as const;

    for (const [name, expected] of abbreviations) {
      expect(clientBillerId("electricity", name), `${name} must not resolve to another disco`).toBe(
        expected,
      );
    }
  });

  it("has no two disco patterns that can match the same provider name", () => {
    const src = readFileSync(join(SRC, "billerCatalogue.ts"), "utf8");
    const table = src.slice(src.indexOf("const map: Array<[RegExp, string]> = ["));
    const body = table.slice(0, table.indexOf("];"));
    const patterns = [...body.matchAll(/\[\/(.+?)\/,\s*"([A-Z]+)"\]/g)].map(([, re, id]) => ({
      re: new RegExp(re),
      id,
    }));
    expect(patterns.length, "the disco pattern table could not be parsed").toBeGreaterThanOrEqual(8);

    const candidates = [
      "ikeja electric", "ekedc - eko", "eko electricity", "abuja electricity distribution", "aedc",
      "port harcourt electric", "phed", "kano electricity", "kedco", "enugu electricity", "eedc",
      "ibadan electricity (ibedc)", "ibedc", "benin electricity distribution", "bedc",
      "jos electricity distribution", "jedc", "kaduna electric", "kaedco",
    ];

    for (const name of candidates) {
      const hits = patterns.filter((p) => p.re.test(name)).map((p) => p.id);
      const distinct = [...new Set(hits)];
      expect(
        distinct.length,
        `"${name}" matches ${distinct.join(" and ")} — an ambiguous disco match sends money to ` +
          `whichever pattern happens to be listed first`,
      ).toBeLessThanOrEqual(1);
    }
  });

  it("drops a disco 9PSB publishes but this platform does not sell", () => {
    expect(clientBillerId("electricity", "Jos Electricity Distribution")).toBeNull();
    expect(clientBillerId("electricity", "JEDC")).toBeNull();
    expect(clientBillerId("electricity", "Kaduna Electric")).toBeNull();
    expect(clientBillerId("electricity", "KAEDCO")).toBeNull();
  });

  it("only ever returns an id the payment route would accept", () => {
    const providerNames = [
      "Ikeja Electric", "EKEDC - Eko", "Abuja Electricity Distribution", "Port Harcourt Electric",
      "Kano Electricity Distribution", "Enugu Electricity Distribution", "Ibadan Electricity (IBEDC)",
      "Benin Electricity Distribution", "Jos Electricity Distribution", "Kaduna Electric",
    ];
    for (const name of providerNames) {
      const id = clientBillerId("electricity", name);
      if (id === null) continue;
      expect(
        DISCO_IDS.includes(id),
        `${name} resolved to "${id}", which POST /api/electricity/pay would reject`,
      ).toBe(true);
    }
  });

  it("drops an unrecognised biller rather than inventing an id", () => {
    expect(clientBillerId("cable", "Some New TV Service")).toBeNull();
    expect(clientBillerId("electricity", "Unknown Power Co")).toBeNull();
  });
});

describe("plan name slugs", () => {
  it("are stable and url-safe", () => {
    expect(slugifyPlanName("DSTV Padi")).toBe("dstv-padi");
    expect(slugifyPlanName("Compact Plus")).toBe("compact-plus");
    expect(slugifyPlanName("  Supa+  ")).toBe("supa");
  });

  it("collapse punctuation rather than leaving separators adrift", () => {
    expect(slugifyPlanName("Nova // Basic")).toBe("nova-basic");
    expect(slugifyPlanName("---Max---")).toBe("max");
  });
});

describe("there is no hardcoded price list anywhere", () => {
  it("the catalogue module contains no naira figures", () => {
    const src = readFileSync(join(SRC, "billerCatalogue.ts"), "utf8");
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    expect(code).not.toMatch(/\b(2150|2950|5300|9000|24500|12500|29500|4200|4500|2250)\b/);
  });

  it("the mobile screen no longer declares a PACKAGES map", () => {
    const src = readFileSync(
      join(SRC, "..", "..", "pulsepay-mobile", "app", "cable.tsx"),
      "utf8",
    );
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    expect(code).not.toContain("const PACKAGES");
    expect(code).toContain("catalogue.packagesFor(provider)");
  });

  it("the web page no longer declares a CABLE_PLANS map", () => {
    const src = readFileSync(
      join(SRC, "..", "..", "pulsepay-web", "src", "pages", "CableTV.tsx"),
      "utf8",
    );
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    expect(code).not.toContain("const CABLE_PLANS");
    expect(code).toContain('"/api/bills/catalogue?kind=cable"');
  });

  it("neither client carries the old price literals any more", () => {
    for (const rel of [
      ["..", "..", "pulsepay-mobile", "app", "cable.tsx"],
      ["..", "..", "pulsepay-web", "src", "pages", "CableTV.tsx"],
    ]) {
      const src = readFileSync(join(SRC, ...rel), "utf8");
      const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
      expect(code, rel.join("/")).not.toMatch(/amount:\s*\d{4,}/);
      expect(code, rel.join("/")).not.toMatch(/price:\s*\d{4,}/);
    }
  });
});

describe("the server prices the cable debit, not the client", () => {
  const routes = readFileSync(join(SRC, "routes", "routes.ts"), "utf8");
  const cable = (() => {
    const at = routes.indexOf("api.transactions.cable.path");
    const next = routes.indexOf("app.post(", at + 10);
    return routes.slice(at, next > at ? next : at + 12000);
  })();

  it("resolves the price through the PulsePay catalogue's vend resolver", () => {
    expect(cable).toContain("await resolveVend({");
    expect(cable).toContain('kind: "cable"');
    expect(cable).toContain("productPublicId: input.planName");
  });

  it("passes the client's figure only as something to compare against", () => {
    expect(cable).toMatch(/quotedAmount:\s*Number\.isFinite\(clientAmountRaw\)/);
    expect(cable).toContain("const amount = priced.amount;");
    expect(cable).not.toContain("priced ? priced.amount : clientAmount");
  });

  it("refuses, without debiting, when the price cannot be confirmed", () => {
    expect(cable).toMatch(/if\s*\(!vend\.ok\)/);
    expect(cable).toContain('vend.reason === "PRICE_UNAVAILABLE" ? 503 : 409');
    expect(cable.indexOf("if (!vend.ok)")).toBeLessThan(cable.indexOf("debitWallet"));
  });

  it("refuses a price CHANGE instead of charging the difference", () => {
    expect(cable).toContain('vend.reason === "PRICE_CHANGED"');
    expect(cable).toContain("currentAmount");
    expect(cable).toContain('logSecurityEvent("cable_price_mismatch"');
  });

  it("hands the mapped vend code to the provider instead of relying on price-matching", () => {
    expect(cable).toContain("itemId: vend.providerProductCode ?? undefined");
  });

  it("still debits base + fee on top of the resolved price", () => {
    expect(cable).toContain("addKobo(toKobo(amount), toKobo(cableConvFee))");
  });
});

describe("the catalogue endpoint", () => {
  const routes = readFileSync(join(SRC, "routes", "routes.ts"), "utf8");
  const handler = routes.slice(
    routes.indexOf('app.get("/api/bills/catalogue"'),
    routes.indexOf('app.get("/api/bills/utility-fee"'),
  );

  it("requires a known kind", () => {
    expect(handler).toContain('kind !== "cable" && kind !== "electricity"');
    expect(handler).toContain("400");
  });

  it("answers 503 rather than an invented list", () => {
    expect(handler).toContain("CATALOGUE_UNAVAILABLE");
    expect(handler).toContain("503");
  });

  it("is authenticated", () => {
    expect(handler).toContain("isAuthenticated");
  });
});

describe("the provider biller id comes from the catalogue that priced the purchase", () => {
  const CABLE_BILLERS = [
    { id: "DSTV", billerId: "CW-DSTV" },
    { id: "GOTV", billerId: "CW-GOTV" },
    { id: "Startimes", billerId: "CW-STARTIMES" },
  ];

  it("resolves the biller from the provider half, ignoring the bouquet", () => {
    expect(billerIdFromCatalogue(CABLE_BILLERS, "DSTV:compe36")).toBe("CW-DSTV");
    expect(billerIdFromCatalogue(CABLE_BILLERS, "DSTV:comple36")).toBe("CW-DSTV");
    expect(billerIdFromCatalogue(CABLE_BILLERS, "DSTV:padi")).toBe("CW-DSTV");
  });

  it("matches the biller case-insensitively, because the clients disagree about case", () => {
    expect(billerIdFromCatalogue(CABLE_BILLERS, "STARTIMES:classic")).toBe("CW-STARTIMES");
    expect(billerIdFromCatalogue(CABLE_BILLERS, "startimes:classic")).toBe("CW-STARTIMES");
    expect(billerIdFromCatalogue(CABLE_BILLERS, "gotv:GOTVMAX")).toBe("CW-GOTV");
  });

  it("works for electricity, where the second half is the meter type", () => {
    const discos = [{ id: "IKEJA", billerId: "BP-IKEJA" }];
    expect(billerIdFromCatalogue(discos, "IKEJA:prepaid")).toBe("BP-IKEJA");
    expect(billerIdFromCatalogue(discos, "IKEJA:postpaid")).toBe("BP-IKEJA");
  });

  it("resolves a bare biller with no second half", () => {
    expect(billerIdFromCatalogue(CABLE_BILLERS, "DSTV")).toBe("CW-DSTV");
  });

  it("is null for a biller the catalogue does not list", () => {
    expect(billerIdFromCatalogue(CABLE_BILLERS, "TSTV:basic")).toBeNull();
  });

  it("is null for an empty or whitespace product key rather than matching something", () => {
    expect(billerIdFromCatalogue(CABLE_BILLERS, "")).toBeNull();
    expect(billerIdFromCatalogue(CABLE_BILLERS, "   ")).toBeNull();
    expect(billerIdFromCatalogue(CABLE_BILLERS, ":compe36")).toBeNull();
  });

  it("treats a blank billerId in the catalogue as absent", () => {
    expect(billerIdFromCatalogue([{ id: "DSTV", billerId: "  " }], "DSTV:compe36")).toBeNull();
  });

  it("is null against an empty catalogue", () => {
    expect(billerIdFromCatalogue([], "DSTV:compe36")).toBeNull();
  });
});

describe("the admin product map still wins over the catalogue", () => {
  const psbBills = readFileSync(join(SRC, "psb-bills.ts"), "utf8");
  const resolver = (() => {
    const at = psbBills.indexOf("async function resolveBillerId");
    return psbBills.slice(at, psbBills.indexOf("\n}", at));
  })();

  it("reads the map first and returns early when it has an entry", () => {
    expect(resolver).toContain("const mapped = map[kind]?.[productKey];");
    expect(resolver.indexOf("mapped")).toBeLessThan(resolver.indexOf("catalogueBillerId"));
    expect(resolver).toMatch(/if \(mapped && String\(mapped\)\.trim\(\)\) return/);
  });

  it("falls back to the catalogue rather than reporting the biller unsellable", () => {
    expect(resolver).toContain("catalogueBillerId(kind, productKey)");
  });

  it("treats a catalogue read failure as unconfigured, not as a definitive refusal", () => {
    expect(resolver).toContain("catch");
    expect(resolver).toMatch(/return null;/);
  });
});
