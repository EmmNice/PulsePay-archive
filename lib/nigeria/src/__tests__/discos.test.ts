/**
 * The DISCO list, and the four places that must agree with it.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THE BUG THIS PINS
 * ─────────────────────────────────────────────────────────────────────────────
 * Web and mobile each declared their own DISCO array, and they had drifted until
 * **not one id was shared**:
 *
 *   mobile / server / biller_brands :  IKEJA, EKO, AEDC, PHED, KANO, ENUGU, IBEDC, BEDC
 *   web                             :  "IKEDC (Ikeja)", "EKEDC (Eko)", "AEDC (Abuja)",
 *                                      "KEDCO (Kano)", "PHED (Port Harcourt)", "JED (Jos)",
 *                                      "EEDC (Enugu)", "IBEDC (Ibadan)", "KAEDCO (Kaduna)"
 *
 * `POST /api/electricity/pay` builds `${disco}:${type}` and resolves it against
 * `bills_product_map_9psb`, keyed on the first set. So a web payment asked for
 * `"IKEDC (Ikeja):prepaid"`, which cannot exist — and the route's schema was
 * `z.string()`, so the wallet was debited before anything noticed.
 *
 * These assertions read the other files as text. That is crude, and it is the only
 * way to state "these four lists are the same list" without a bundler — which is
 * precisely the invariant that failed silently for however long it was broken.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { DISCOS, DISCO_IDS, DISCO_ID_TUPLE, discoById, isKnownDisco } from "../discos";

const REPO = path.resolve(__dirname, "../../../..");
const read = (rel: string) => fs.readFileSync(path.join(REPO, rel), "utf8");

describe("the shared list itself", () => {
  it("holds exactly the eight DISCOs the payment API accepts", () => {
    /*
     * Eight, not the eleven that exist nationally. A tile for a DISCO the API refuses
     * is worse than an absent one: the customer picks it, types a meter number and an
     * amount, and only then finds out. Jos, Kaduna and Yola are deliberately absent.
     */
    expect(DISCO_IDS).toEqual(["IKEJA", "EKO", "AEDC", "PHED", "KANO", "ENUGU", "IBEDC", "BEDC"]);
  });

  it("gives every DISCO a label and a coverage hint", () => {
    // The hint is how somebody tells Eko from Ikeja, which are both "Lagos".
    for (const d of DISCOS) {
      expect(d.label.trim().length).toBeGreaterThan(0);
      expect(d.hint.trim().length).toBeGreaterThan(0);
    }
  });

  it("has no duplicate ids", () => {
    expect(new Set(DISCO_IDS).size).toBe(DISCO_IDS.length);
  });

  it("uses ids that are safe to send to a provider", () => {
    /*
     * No spaces, no parentheses, no lowercase. This is the specific shape web got
     * wrong — "IKEDC (Ikeja)" is a display string, and sending one as an id is what
     * produced an unresolvable product key.
     */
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
    /*
     * The whole point. As `z.string()` the debit happened first and the impossibility
     * was discovered afterwards; as an enum an unknown DISCO is a 400 before any money
     * moves.
     */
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
     * Named individually because these exact strings were being sent to the provider.
     * If one comes back, electricity is silently broken on web again.
     *
     * Comments are stripped first. The file now DOCUMENTS the old ids so the next
     * person understands what went wrong, and a test that could not tell an
     * explanation from a live value would make writing that explanation impossible.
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
    /*
     * `biller_brands.biller_id` is what the logo resolver keys on, so a DISCO present
     * in one list and absent from the other renders a blank tile or an orphan row.
     */
    const seed = read("artifacts/api-server/src/migrate_biller_brands.ts");
    const seeded = [...seed.matchAll(/billerId:\s*"([A-Z]+)",\s*kind:\s*"disco"/g)].map((m) => m[1]);
    expect(seeded.sort()).toEqual([...DISCO_IDS].sort());
  });
});
