/**
 * Every disco and cable provider the app can send must resolve to a VTpass serviceID.
 *
 * ## The bug this exists for
 *
 * Reported as: "VTpass electricity and cable is not paying, they are just refunding me. The loading
 * happens quick, I don't think the API is being called."
 *
 * It was not being called. `VTPASS_SERVICE_IDS.electricity` was keyed in VTpass's vocabulary —
 * `ikejaelectric`, `ekoelectric`, `abujaelectric`, … — while the route builds its `productKey` from
 * the shared disco ids: `${input.disco}:${input.type}`, e.g. `IKEJA:prepaid` (routes.ts:2263).
 * `normaliseBillerKey` only lowercases and strips punctuation, so `"IKEJA"` became `"ikeja"`, which
 * was not a key in that table. The intersection of the two vocabularies was EMPTY.
 *
 * So `serviceIdFor` returned null for all eight discos, `resolveProductForKind` returned null,
 * `deliverBill` returned `unconfigured`, and `bills.deliverBill` turned that into a refund and a 502
 * — before any HTTPS request existed. The customer was debited and refunded in milliseconds with the
 * provider never contacted, which is precisely how it was described.
 *
 * ## Why this test is shaped this way
 *
 * Every existing VTpass test passed throughout, because they all supply their own productKey. A test
 * that picks its own input cannot catch a disagreement about what the input IS. So this one takes the
 * ids from `@workspace/nigeria` — the same source the route enum and both apps are built from — and
 * asserts the table answers for each of them. There is no hardcoded list here on purpose: adding a
 * ninth disco fails this test until the mapping is extended, which is the only way the two stay in
 * step.
 */
import { describe, expect, it } from "vitest";
import { DISCOS, DISCO_IDS } from "@workspace/nigeria";
import { VTPASS_SERVICE_IDS, normaliseBillerKey, serviceIdFor } from "../vtpassCatalogue.js";

describe("electricity: every disco the route accepts resolves to a serviceID", () => {
  it("resolves all eight, for both meter registers", () => {
    expect(DISCO_IDS.length).toBeGreaterThan(0);

    for (const disco of DISCO_IDS) {
      for (const register of ["prepaid", "postpaid"] as const) {
        // Exactly what routes.ts builds: `${input.disco}:${input.type}`.
        const productKey = `${disco}:${register}`;
        const serviceID = serviceIdFor("electricity", productKey);
        expect(
          serviceID,
          `${productKey} must map to a VTpass serviceID — null here means the customer is debited ` +
            `and refunded with no HTTP call made`,
        ).toBeTruthy();
      }
    }
  });

  it("maps each disco to the serviceID VTpass actually publishes", () => {
    /*
     * Pinned by value, not merely non-null. A mapping that resolves to the WRONG disco is worse than
     * one that resolves to nothing: it would vend a real payment to a real meter at another
     * distributor, and that money is not recoverable.
     */
    const expected: Record<string, string> = {
      IKEJA: "ikeja-electric",
      EKO: "eko-electric",
      AEDC: "abuja-electric",
      PHED: "portharcourt-electric",
      KANO: "kano-electric",
      ENUGU: "enugu-electric",
      IBEDC: "ibadan-electric",
      BEDC: "benin-electric",
    };

    // The two lists must describe the same set, or this test is silently checking less than it looks.
    expect(new Set(Object.keys(expected))).toEqual(new Set(DISCO_IDS));

    for (const [disco, serviceID] of Object.entries(expected)) {
      expect(serviceIdFor("electricity", `${disco}:prepaid`), disco).toBe(serviceID);
    }
  });

  it("keeps the disco LABEL resolving too, since it is the other name in circulation", () => {
    /*
     * "Ikeja Electric", "Abuja Electric" and the rest are what the brand catalogue shows and what a
     * hand-written product map is most likely to contain. They normalise onto the VTpass aliases.
     */
    for (const disco of DISCOS) {
      const fromLabel = serviceIdFor("electricity", `${disco.label}:prepaid`);
      const fromId = serviceIdFor("electricity", `${disco.id}:prepaid`);
      expect(fromLabel, `${disco.label} (${disco.id})`).toBe(fromId);
    }
  });

  it("still answers for a VTpass service name, so either vocabulary works", () => {
    // The aliases are what the table used to hold exclusively. They must keep working.
    expect(serviceIdFor("electricity", "ikeja-electric:prepaid")).toBe("ikeja-electric");
    expect(serviceIdFor("electricity", "IKEJA_ELECTRIC:postpaid")).toBe("ikeja-electric");
  });

  it("refuses a disco this platform does not sell", () => {
    // Not a "resolve everything" table — an unknown biller must still be null so the chain moves on
    // rather than vending somewhere arbitrary.
    expect(serviceIdFor("electricity", "NOTADISCO:prepaid")).toBeNull();
    expect(serviceIdFor("electricity", ":prepaid")).toBeNull();
    expect(serviceIdFor("electricity", "")).toBeNull();
  });
});

describe("cable: every provider the route accepts resolves to a serviceID", () => {
  /*
   * The route enum is `z.enum(['DSTV','GOTV','Startimes'])` (shared-routes.ts) and the productKey is
   * `${input.provider}:${input.planName}`. These already resolved — cable's failure is the price
   * guard further down, not the serviceID — but they are pinned so the electricity mistake cannot be
   * repeated here, where it would look identical from the outside.
   */
  const ROUTE_PROVIDERS = ["DSTV", "GOTV", "Startimes"] as const;

  it("resolves each one", () => {
    for (const provider of ROUTE_PROVIDERS) {
      expect(
        serviceIdFor("cable", `${provider}:compact`),
        `${provider} must map to a VTpass serviceID`,
      ).toBeTruthy();
    }
  });

  it("maps them to the right service", () => {
    expect(serviceIdFor("cable", "DSTV:compact")).toBe("dstv");
    expect(serviceIdFor("cable", "GOTV:jolli")).toBe("gotv");
    expect(serviceIdFor("cable", "Startimes:nova")).toBe("startimes");
  });
});

describe("the lookup contract itself", () => {
  it("normalises the way the tables assume", () => {
    // If this ever stops holding, every key in VTPASS_SERVICE_IDS is suspect.
    expect(normaliseBillerKey("IKEJA")).toBe("ikeja");
    expect(normaliseBillerKey("ikeja-electric")).toBe("ikejaelectric");
    expect(normaliseBillerKey("Ikeja Electric")).toBe("ikejaelectric");
    expect(normaliseBillerKey("IKEJA_ELECTRIC")).toBe("ikejaelectric");
  });

  it("has no key that normalisation could never produce", () => {
    /*
     * The shape of the original defect, caught generically: a key containing an uppercase letter or
     * punctuation can never be matched, because every lookup normalises first. Such an entry is dead
     * weight that reads as working configuration.
     */
    for (const [kind, table] of Object.entries(VTPASS_SERVICE_IDS)) {
      for (const key of Object.keys(table)) {
        expect(
          normaliseBillerKey(key),
          `${kind}.${key} can never be matched — a lookup key must already be normalised`,
        ).toBe(key);
      }
    }
  });
});
