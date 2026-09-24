import { describe, expect, it } from "vitest";
import { DISCOS, DISCO_IDS } from "@workspace/nigeria";
import { VTPASS_SERVICE_IDS, normaliseBillerKey, serviceIdFor } from "../vtpassCatalogue.js";

describe("electricity: every disco the route accepts resolves to a serviceID", () => {
  it("resolves all eight, for both meter registers", () => {
    expect(DISCO_IDS.length).toBeGreaterThan(0);

    for (const disco of DISCO_IDS) {
      for (const register of ["prepaid", "postpaid"] as const) {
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

    expect(new Set(Object.keys(expected))).toEqual(new Set(DISCO_IDS));

    for (const [disco, serviceID] of Object.entries(expected)) {
      expect(serviceIdFor("electricity", `${disco}:prepaid`), disco).toBe(serviceID);
    }
  });

  it("keeps the disco LABEL resolving too, since it is the other name in circulation", () => {
    for (const disco of DISCOS) {
      const fromLabel = serviceIdFor("electricity", `${disco.label}:prepaid`);
      const fromId = serviceIdFor("electricity", `${disco.id}:prepaid`);
      expect(fromLabel, `${disco.label} (${disco.id})`).toBe(fromId);
    }
  });

  it("still answers for a VTpass service name, so either vocabulary works", () => {
    expect(serviceIdFor("electricity", "ikeja-electric:prepaid")).toBe("ikeja-electric");
    expect(serviceIdFor("electricity", "IKEJA_ELECTRIC:postpaid")).toBe("ikeja-electric");
  });

  it("refuses a disco this platform does not sell", () => {
    expect(serviceIdFor("electricity", "NOTADISCO:prepaid")).toBeNull();
    expect(serviceIdFor("electricity", ":prepaid")).toBeNull();
    expect(serviceIdFor("electricity", "")).toBeNull();
  });
});

describe("cable: every provider the route accepts resolves to a serviceID", () => {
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
    expect(normaliseBillerKey("IKEJA")).toBe("ikeja");
    expect(normaliseBillerKey("ikeja-electric")).toBe("ikejaelectric");
    expect(normaliseBillerKey("Ikeja Electric")).toBe("ikejaelectric");
    expect(normaliseBillerKey("IKEJA_ELECTRIC")).toBe("ikejaelectric");
  });

  it("has no key that normalisation could never produce", () => {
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
