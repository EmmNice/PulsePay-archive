/**
 * The biller catalogue: prices come from the provider, and from nowhere else.
 *
 * ## What was wrong
 *
 * Cable packages and prices were hardcoded in each client, and the clients disagreed about
 * nearly every figure:
 *
 *   | Package            | mobile  | web     |
 *   |--------------------|---------|---------|
 *   | DSTV Premium       | ₦24,500 | ₦29,500 |
 *   | DSTV Compact       | ₦9,000  | ₦12,500 |
 *   | DSTV Yanga         | ₦2,950  | ₦4,200  |
 *   | Startimes Classic  | ₦2,250  | ₦4,500  |
 *
 * At least one client was wrong for every package, and since `POST /api/cable/pay` debited
 * the client's `amount` verbatim, the wrong price was also the charged price.
 *
 * These tests pin the parsing of the provider response — the layer most likely to break
 * when 9PSB changes a field — and the two properties that keep the fix honest: no hardcoded
 * fallback anywhere, and the server pricing the debit itself.
 */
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
  /** The shape 9PSB actually returns, from its Postman collection. */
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
    // A price list that is not monotonic reads as unsorted rather than as a decision.
    const { packages } = packagesFromFields(cableFields);
    expect(packages.map((p) => p.label)).toEqual(["DSTV Padi", "DSTV Compact", "DSTV Premium"]);
  });

  it("keeps the provider's own label and item id", () => {
    const { packages } = packagesFromFields(cableFields);
    // The itemId is what the biller resolves on vend; losing it would mean guessing.
    expect(packages[0]).toMatchObject({ itemId: "CB102", label: "DSTV Padi", planName: "dstv-padi" });
  });

  it("finds the customer identifier field", () => {
    expect(packagesFromFields(cableFields).customerIdField).toBe("customerId");
  });

  it("treats a biller with no priced items as amount-entered", () => {
    /*
     * Electricity: the select field carries meter TYPE (prepaid/postpaid) with no amount,
     * and the customer types the figure. The clients branch on this rather than on the
     * product kind, so a provider that starts returning packages needs no client change.
     */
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
    /*
     * A ₦0 package would render as free and debit nothing. 9PSB omits `amount` on selection
     * fields whose price the customer supplies, so an amount-less item is a category rather
     * than a product.
     */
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
  /*
   * The clients, the `planName`s in the ledger, and the zod enum on `POST /api/cable/pay`
   * all speak DSTV / GOTV / Startimes. The provider says "DSTV Subscription". Mapping keeps
   * that contract stable, so this change needs no migration of historic descriptions.
   */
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
    /*
     * ── THE COLLISION THAT WAS SENDING MONEY TO THE WRONG DISTRIBUTOR ────────
     *
     * `aedc` is a substring of `KAEDCO`, Kaduna's own abbreviation, and the Abuja pattern was
     * unbounded and tested first — so "KAEDCO" resolved to **AEDC**. `fetchFromProvider` keeps the
     * first biller per client id, so whichever 9PSB returned first claimed the AEDC slot: with
     * Kaduna first, every Abuja payment would have gone to 9PSB's Kaduna biller id. Real money, real
     * meter, wrong distributor, unrecoverable.
     *
     * `bedc` is likewise inside `IBEDC` (Ibadan), and that one was masked purely by line order.
     *
     * Asserted as "no name may match two patterns" rather than as two examples, because the property
     * is what was broken. Any future abbreviation that overlaps an existing one fails here rather
     * than after somebody reorders the list.
     */
    /*
     * ── THESE ARE THE NAMES 9PSB ACTUALLY SENDS ──────────────────────────────
     *
     * Measured 2026-09-14: `GET /billspayment/billers/1` names every disco by ABBREVIATION —
     * "IKEDC", "EKEDC", "IEDC", "AEDC", "EEDC", "PHED", "KEDCO", "BEDC", "JEDC", "KEDC", "YEDC".
     *
     * `["EKEDC", null]` used to sit in this list. That was recording the BUG rather than a
     * guarantee: EKEDC is Eko Electricity Distribution Company, and returning null for it meant
     * 9PSB's Eko biller was dropped from the catalogue on every refresh. Ikeja and Ibadan were
     * dropped the same way, so the three biggest discos we sell could only be served by the fallback
     * provider — which is what made electricity a single-provider product and the 14 September
     * outage possible.
     *
     * The property this test exists for is untouched: no name may resolve to a DIFFERENT disco. Its
     * generic form — no two patterns matching one name — is asserted in the next test, and passes.
     */
    const abbreviations = [
      ["IKEJA", "IKEJA"], ["IKEDC", "IKEJA"],
      ["EKO", "EKO"], ["EKEDC", "EKO"],
      ["AEDC", "AEDC"], ["PHED", "PHED"], ["KEDCO", "KANO"], ["EEDC", "ENUGU"],
      ["IBEDC", "IBEDC"], ["IEDC", "IBEDC"],
      ["BEDC", "BEDC"],
      /*
       * 9PSB publishes these; PulsePay does not sell them, so they resolve to nothing. Each is still
       * NAMED in the map, so it starts working the day the disco is added to the shared DISCOS list.
       *
       * `KEDC` (Kaduna) against `KEDCO` (Kano) is the near-miss to keep an eye on: the trailing word
       * boundary is the only thing separating them.
       */
      ["JEDC", null], ["KAEDCO", null], ["KEDC", null], ["YEDC", null],
    ] as const;

    for (const [name, expected] of abbreviations) {
      expect(clientBillerId("electricity", name), `${name} must not resolve to another disco`).toBe(
        expected,
      );
    }
  });

  it("has no two disco patterns that can match the same provider name", () => {
    /*
     * The generic form of the same property, read straight out of the source so it covers patterns
     * this test does not know about. Every disco's own name and abbreviation is fed to every pattern;
     * two hits on one input is the collision.
     */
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
    /*
     * Jos and Kaduna are real 9PSB billers and are NOT in `DISCO_ID_TUPLE`, so
     * `POST /api/electricity/pay` refuses them with a 400. They were being returned like any other
     * id, which contradicted this function's own stated reason for dropping unknown billers — the
     * catalogue advertised two distributors to the apps that the purchase route would reject, so a
     * customer in Jos could pick their own disco from the tiles and be told it was invalid.
     *
     * The patterns are deliberately still there: the day either is added to the shared DISCOS list,
     * it starts resolving with no edit to `clientBillerId`.
     */
    expect(clientBillerId("electricity", "Jos Electricity Distribution")).toBeNull();
    expect(clientBillerId("electricity", "JEDC")).toBeNull();
    expect(clientBillerId("electricity", "Kaduna Electric")).toBeNull();
    expect(clientBillerId("electricity", "KAEDCO")).toBeNull();
  });

  it("only ever returns an id the payment route would accept", () => {
    /*
     * The general property, asserted against the same list the route's zod enum is built from. A
     * mapping that resolves to an id the enum rejects is a dead end by construction, and this is the
     * assertion that makes adding one impossible rather than merely discouraged.
     *
     * Names drawn from every disco in the shared list plus the two 9PSB extras, so the test exercises
     * both branches — accepted and dropped — without hardcoding which is which.
     */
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
    /*
     * Returning the provider's raw name would put an id on the wire that the purchase
     * route's zod enum rejects. A missing biller is visible; a biller that 400s on payment
     * is not.
     */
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
  /*
   * The point of the whole change. A "temporary" seed list would quietly become the thing
   * everybody trusts again, which is how the clients came to disagree in the first place.
   */
  it("the catalogue module contains no naira figures", () => {
    const src = readFileSync(join(SRC, "billerCatalogue.ts"), "utf8");
    const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    // The old lists were 4-5 digit literals: 2150, 9000, 12500, 29500.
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
  /*
   * Bounded by the next route registration rather than by a character budget.
   *
   * It was `+ 6000`, which silently stopped covering the end of the handler when the pricing block
   * grew — the `addKobo` assertion below fell outside the window and failed for a reason that had
   * nothing to do with the property. A slice that can quietly stop containing the thing under test
   * is worse than a long one.
   */
  const cable = (() => {
    const at = routes.indexOf("api.transactions.cable.path");
    const next = routes.indexOf("app.post(", at + 10);
    return routes.slice(at, next > at ? next : at + 12000);
  })();

  it("resolves the price through the PulsePay catalogue's vend resolver", () => {
    /*
     * This asserted `resolveCataloguePrice("cable", ...)` — a bare price lookup. It has been replaced
     * by `resolveVend`, which prices from the provider AND refuses a package an operator has
     * disabled, resolves the mapped vend code, and compares against what the customer was shown.
     * The property this test names is unchanged: the figure debited comes from the server.
     */
    expect(cable).toContain("await resolveVend({");
    expect(cable).toContain('kind: "cable"');
    expect(cable).toContain("productPublicId: input.planName");
  });

  it("passes the client's figure only as something to compare against", () => {
    /*
     * `quotedAmount` is the client's number and the resolver never charges it — it exists so a stale
     * client build can be DETECTED. The old handler's twenty-line docblock established the same rule
     * by argument; it is now a parameter name.
     */
    expect(cable).toMatch(/quotedAmount:\s*Number\.isFinite\(clientAmountRaw\)/);
    expect(cable).toContain("const amount = priced.amount;");
    expect(cable).not.toContain("priced ? priced.amount : clientAmount");
  });

  it("refuses, without debiting, when the price cannot be confirmed", () => {
    /*
     * The honest failure. billerCatalogue.ts's own rule: "a screen that says packages unavailable,
     * try again is honest; a screen quoting ₦9,000 for a ₦12,500 bouquet is not."
     */
    expect(cable).toMatch(/if\s*\(!vend\.ok\)/);
    expect(cable).toContain('vend.reason === "PRICE_UNAVAILABLE" ? 503 : 409');
    expect(cable.indexOf("if (!vend.ok)")).toBeLessThan(cable.indexOf("debitWallet"));
  });

  it("refuses a price CHANGE instead of charging the difference", () => {
    /*
     * The behaviour change, pinned so it cannot quietly revert. The old code logged
     * `cable_price_mismatch` and charged the catalogue price, reasoning that a stale client build
     * should not block a purchase. It should when the difference is real: the customer pressed
     * Confirm against a figure, and debiting a different one without asking again is not theirs to
     * consent to. A rounding-sized difference still passes — see PRICE_DRIFT_TOLERANCE_NGN.
     */
    expect(cable).toContain('vend.reason === "PRICE_CHANGED"');
    expect(cable).toContain("currentAmount");
    // Still recorded, because a persistent mismatch means a client is quoting a price it cannot charge.
    expect(cable).toContain('logSecurityEvent("cable_price_mismatch"');
  });

  it("hands the mapped vend code to the provider instead of relying on price-matching", () => {
    /*
     * `resolveBillsItemId` opens with "An explicit itemId from the caller always wins", and this is
     * the caller finally having one. Without it both providers pick the bouquet by matching the
     * debited amount against their own catalogue, which is why a purchase failed outright whenever
     * the two catalogues disagreed. Safe only because resolveVend has already checked the live price.
     */
    expect(cable).toContain("itemId: vend.providerProductCode ?? undefined");
  });

  it("still debits base + fee on top of the resolved price", () => {
    // The resolver supplies the base. The convenience fee is added by the route, as before.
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


/**
 * Cable was priced from 9PSB and then declared unsellable by 9PSB.
 *
 * `resolveCataloguePrice` prices the debit from this catalogue, which is fetched from 9PSB and
 * carries `billerId` on every biller. `psb-bills.resolveBillerId` read only the admin product
 * map in `bank_controls`, keyed by the WHOLE product key — `cable["DSTV:compe36"]` — so it
 * needed one hand-written entry per bouquet before any cable payment could vend. None existed,
 * so every cable purchase priced correctly, debited the customer, and then answered
 * `unconfigured` as though 9PSB did not sell cable.
 *
 * Measured against the live 9PSB sandbox, 2026-09-07: category `4 = CABLE TV`, billers
 * `CW-DSTV` / `CW-GOTV` / `CW-STARTIMES`, 71 priced bouquets under DSTV. The vend path simply
 * could not see what the pricing path already had.
 *
 * Two cable purchases that day both ended `bill_provider = null, status = refunded` — null
 * because no provider ever wrote a reference, which is the signature of every provider
 * answering `unconfigured` rather than of a failed vend.
 */
describe("the provider biller id comes from the catalogue that priced the purchase", () => {
  /** The billers as 9PSB actually returns them, mapped to the ids the clients use. */
  const CABLE_BILLERS = [
    { id: "DSTV", billerId: "CW-DSTV" },
    { id: "GOTV", billerId: "CW-GOTV" },
    { id: "Startimes", billerId: "CW-STARTIMES" },
  ];

  it("resolves the biller from the provider half, ignoring the bouquet", () => {
    /*
     * The whole point. A biller id names the BILLER, so every DStv bouquet resolves to the same
     * `CW-DSTV` and there is nothing per-package to hand-map.
     */
    expect(billerIdFromCatalogue(CABLE_BILLERS, "DSTV:compe36")).toBe("CW-DSTV");
    expect(billerIdFromCatalogue(CABLE_BILLERS, "DSTV:comple36")).toBe("CW-DSTV");
    expect(billerIdFromCatalogue(CABLE_BILLERS, "DSTV:padi")).toBe("CW-DSTV");
  });

  it("matches the biller case-insensitively, because the clients disagree about case", () => {
    // The catalogue holds "Startimes"; a client may send "STARTIMES" or "startimes".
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
    // Not an error — it reports `unconfigured`, so the chain moves on with no vend attempted.
    expect(billerIdFromCatalogue(CABLE_BILLERS, "TSTV:basic")).toBeNull();
  });

  it("is null for an empty or whitespace product key rather than matching something", () => {
    expect(billerIdFromCatalogue(CABLE_BILLERS, "")).toBeNull();
    expect(billerIdFromCatalogue(CABLE_BILLERS, "   ")).toBeNull();
    expect(billerIdFromCatalogue(CABLE_BILLERS, ":compe36")).toBeNull();
  });

  it("treats a blank billerId in the catalogue as absent", () => {
    // A provider row with no id is not a biller we can send money to.
    expect(billerIdFromCatalogue([{ id: "DSTV", billerId: "  " }], "DSTV:compe36")).toBeNull();
  });

  it("is null against an empty catalogue", () => {
    expect(billerIdFromCatalogue([], "DSTV:compe36")).toBeNull();
  });
});

describe("the admin product map still wins over the catalogue", () => {
  const psbBills = readFileSync(join(SRC, "psb-bills.ts"), "utf8");
  /*
   * Bounded by the function's own closing brace rather than by a character budget.
   *
   * It was `+ 1200`, which silently stopped covering the catch block as soon as the function grew —
   * and it grew when the "catalogue answered, and has no such biller" case was given its own log
   * line, so the `return null;` this suite asserts on fell outside the window. A slice that can
   * quietly stop containing the thing under test is worse than a long one.
   */
  const resolver = (() => {
    const at = psbBills.indexOf("async function resolveBillerId");
    return psbBills.slice(at, psbBills.indexOf("\n}", at));
  })();

  it("reads the map first and returns early when it has an entry", () => {
    /*
     * Order matters and is asserted on order, not just presence: an operator who has mapped a
     * biller deliberately — to a different 9PSB id, or to work around a catalogue error — must
     * not be silently overridden by the fallback.
     */
    expect(resolver).toContain("const mapped = map[kind]?.[productKey];");
    expect(resolver.indexOf("mapped")).toBeLessThan(resolver.indexOf("catalogueBillerId"));
    expect(resolver).toMatch(/if \(mapped && String\(mapped\)\.trim\(\)\) return/);
  });

  it("falls back to the catalogue rather than reporting the biller unsellable", () => {
    expect(resolver).toContain("catalogueBillerId(kind, productKey)");
  });

  it("treats a catalogue read failure as unconfigured, not as a definitive refusal", () => {
    /*
     * The catalogue is a network read. Throwing here would surface as a vend error; returning
     * null reports `unconfigured`, so nothing is sent and the chain moves on — which is the
     * direction that cannot double-spend.
     */
    expect(resolver).toContain("catch");
    expect(resolver).toMatch(/return null;/);
  });
});
