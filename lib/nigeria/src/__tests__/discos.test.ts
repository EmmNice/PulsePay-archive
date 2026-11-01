/**
 * The DISCO list, and the four places that must agree with it.
 *
 * `POST /api/electricity/pay` resolves `${disco}:${type}` against `bills_product_map_9psb`, so every
 * client must send the shared ids. These assertions read the other files as text, which is the only
 * way to compare the lists without a bundler.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { DISCOS, DISCO_IDS, DISCO_ID_TUPLE, discoById, isKnownDisco } from "../discos";

const REPO = path.resolve(__dirname, "../../../..");
const read = (rel: string) => fs.readFileSync(path.join(REPO, rel), "utf8");

describe("the shared list itself", () => {
  it("holds exactly the eight DISCOs the payment API accepts", () => {
    /* Jos, Kaduna and Yola are omitted because the payment API cannot vend to them. */
    expect(DISCO_IDS).toEqual(["IKEJA", "EKO", "AEDC", "PHED", "KANO", "ENUGU", "IBEDC", "BEDC"]);
  });

  it("gives every DISCO a label and a coverage hint", () => {
    // The hint distinguishes Eko from Ikeja, which are both in Lagos.
    for (const d of DISCOS) {
      expect(d.label.trim().length).toBeGreaterThan(0);
      expect(d.hint.trim().length).toBeGreaterThan(0);
    }
  });

  it("has no duplicate ids", () => {
    expect(new Set(DISCO_IDS).size).toBe(DISCO_IDS.length);
  });

  it("uses ids that are safe to send to a provider", () => {
    /* A display string such as "IKEDC (Ikeja)" sent as an id gives an unresolvable product key. */
    for (const id of DISCO_IDS) {
      expect(id).toMatch(/^[A-Z]+$/);
    }
  });

  it("exposes a tuple z.enum can accept", () => {
    // z.enum needs at least one literal and rejects string[].
    expect(DISCO_ID_TUPLE.length).toBeGreaterThan(0);
    expect(DISCO_ID_TUPLE).toEqual([...DISCO_IDS]);
  });

  it("recognises known ids and rejects the old web labels", () => {
    expect(isKnownDisco("IKEJA")).toBe(true);
    expect(isKnownDisco("IKEDC (Ikeja)")).toBe(false);
    expect(isKnownDisco("JED (Jos)")).toBe(false);
    expect(isKnownDisco("ikeja")).toBe(false);
    expect(isKnownDisco(null)).toBe(false);
    expect(isKnownDisco(undefined)).toBe(false);
    expect(discoById("BEDC")?.label).toBe("Benin Electric");
    expect(discoById("KAEDCO")).toBeUndefined();
  });
});

describe("the server validates against it before taking money", () => {
  const schema = read("artifacts/api-server/src/shared-routes.ts");

  it("types disco as an enum built from the shared list, not a free string", () => {
    /* As an enum, an unknown DISCO is a 400 before any money moves. */
    const block = schema.slice(schema.indexOf("electricity: {"));
    const body = block.slice(0, block.indexOf("cable: {"));
    expect(body).toMatch(/disco:\s*z\.enum\(DISCO_ID_TUPLE\)/);
    expect(body).not.toMatch(/disco:\s*z\.string\(\)/);
  });

  it("imports the list rather than restating it", () => {
    expect(schema).toMatch(/import\s*\{\s*DISCO_ID_TUPLE\s*\}\s*from\s*['"]@workspace\/nigeria['"]/);
  });
});

describe("both apps derive their tiles from it", () => {
  it("mobile builds DISCO_BRANDS from the shared list", () => {
    const mobile = read("artifacts/pulsepay-mobile/lib/providerBrands.ts");
    expect(mobile).toMatch(/DISCOS as SHARED_DISCOS.*from '@workspace\/nigeria'/);
    expect(mobile).toMatch(/DISCO_BRANDS[\s\S]{0,120}SHARED_DISCOS\.map/);
    // No hand-written id literals left in the disco block.
    expect(mobile).not.toMatch(/id: 'IKEJA', label:/);
  });

  it("web builds its DISCOS from the shared list", () => {
    const web = read("artifacts/pulsepay-web/src/pages/Electricity.tsx");
    expect(web).toMatch(/DISCOS as SHARED_DISCOS.*from ["']@workspace\/nigeria["']/);
    expect(web).toMatch(/const DISCOS = SHARED_DISCOS\.map/);
  });

  it("web no longer contains any of the old mismatched ids", () => {
    /*
     * These exact strings would break electricity payments on web. Comments are stripped
     * first, because the file may mention the old ids in explanation.
     */
    const web = read("artifacts/pulsepay-web/src/pages/Electricity.tsx")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    for (const stale of [
      '"IKEDC (Ikeja)"',
      '"EKEDC (Eko)"',
      '"AEDC (Abuja)"',
      '"KEDCO (Kano)"',
      '"PHED (Port Harcourt)"',
      '"JED (Jos)"',
      '"EEDC (Enugu)"',
      '"IBEDC (Ibadan)"',
      '"KAEDCO (Kaduna)"',
    ]) {
      expect(web).not.toContain(stale);
    }
  });
});

describe("the seeded brand catalogue agrees", () => {
  it("seeds a biller_brands row for every DISCO and no others", () => {
    /* The logo resolver keys on `biller_brands.biller_id`, so a mismatch gives a blank tile. */
    const seed = read("artifacts/api-server/src/migrate_biller_brands.ts");
    const seeded = [...seed.matchAll(/billerId:\s*"([A-Z]+)",\s*kind:\s*"disco"/g)].map((m) => m[1]);
    expect(seeded.sort()).toEqual([...DISCO_IDS].sort());
  });
});
