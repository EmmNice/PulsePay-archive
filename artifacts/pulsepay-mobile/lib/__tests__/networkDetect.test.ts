import { describe, expect, it } from "vitest";

import {
  KNOWN_PREFIXES,
  NETWORK_IDS,
  detectNetwork,
  isCompleteNigerianMsisdn,
  localPrefix,
  networkLabel,
  normaliseNetworkName,
} from "@workspace/nigeria";

describe("reducing what a customer typed to a prefix", () => {
  it("handles the four forms people actually enter", () => {
    for (const input of ["08031234567", "8031234567", "+2348031234567", "2348031234567"]) {
      expect(localPrefix(input), input).toBe("0803");
    }
  });

  it("ignores spaces, dashes and brackets", () => {
    expect(localPrefix("0803 123 4567")).toBe("0803");
    expect(localPrefix("0803-123-4567")).toBe("0803");
    expect(localPrefix("(0803) 1234567")).toBe("0803");
  });

  it("returns nothing for a number too short to tell", () => {
    expect(localPrefix("080")).toBeNull();
    expect(localPrefix("")).toBeNull();
    expect(localPrefix(null)).toBeNull();
    expect(localPrefix("abc")).toBeNull();
  });
});

describe("detecting the network", () => {
  it("identifies the number from the report", () => {
    expect(detectNetwork("09154800783")).toBe("Glo");
  });

  it("covers every network", () => {
    expect(detectNetwork("08031234567")).toBe("MTN");
    expect(detectNetwork("08021234567")).toBe("Airtel");
    expect(detectNetwork("08051234567")).toBe("Glo");
    expect(detectNetwork("08091234567")).toBe("9mobile");
  });

  it("knows the prefixes the old web-only table was missing", () => {
    expect(detectNetwork("08101234567")).toBe("MTN");
    expect(detectNetwork("08141234567")).toBe("MTN");
    expect(detectNetwork("08111234567")).toBe("Glo");
    expect(detectNetwork("09011234567")).toBe("Airtel");
  });

  it("works from the international form too", () => {
    expect(detectNetwork("+2349154800783")).toBe("Glo");
    expect(detectNetwork("2348031234567")).toBe("MTN");
  });

  it("returns null rather than guessing on an unknown prefix", () => {
    expect(detectNetwork("07041234567")).toBeNull();
    expect(detectNetwork("01234567890")).toBeNull();
    expect(detectNetwork("09991234567")).toBeNull();
  });

  it("returns null while the number is still being typed", () => {
    expect(detectNetwork("080")).toBeNull();
    expect(detectNetwork("")).toBeNull();
  });

  it("assigns every known prefix to exactly one network", () => {
    expect(new Set(KNOWN_PREFIXES).size).toBe(KNOWN_PREFIXES.length);
  });

  it("returns only ids the backend accepts", () => {
    for (const prefix of KNOWN_PREFIXES) {
      const id = detectNetwork(`${prefix}1234567`);
      expect(NETWORK_IDS, prefix).toContain(id);
    }
  });
});

describe("matching a network name from the provider", () => {
  it("accepts the provider's own casing", () => {
    expect(normaliseNetworkName("GLO")).toBe("Glo");
    expect(normaliseNetworkName("MTN")).toBe("MTN");
    expect(normaliseNetworkName("AIRTEL")).toBe("Airtel");
    expect(normaliseNetworkName("9MOBILE")).toBe("9mobile");
  });

  it("accepts the older and newer names for 9mobile", () => {
    expect(normaliseNetworkName("Etisalat")).toBe("9mobile");
    expect(normaliseNetworkName("T2")).toBe("9mobile");
    expect(normaliseNetworkName("9 mobile")).toBe("9mobile");
  });

  it("tolerates decoration around the name", () => {
    expect(normaliseNetworkName(" mtn nigeria ")).toBe("MTN");
    expect(normaliseNetworkName("Glo-Mobile")).toBe("Glo");
  });

  it("returns null for nothing useful", () => {
    expect(normaliseNetworkName("")).toBeNull();
    expect(normaliseNetworkName(null)).toBeNull();
    expect(normaliseNetworkName("unknown carrier")).toBeNull();
  });
});

describe("labels and completeness", () => {
  it("shows 9mobile as T2, its current brand", () => {
    expect(networkLabel("9mobile")).toBe("T2");
    expect(networkLabel("MTN")).toBe("MTN");
  });

  it("knows when a number is long enough to buy for", () => {
    expect(isCompleteNigerianMsisdn("09154800783")).toBe(true);
    expect(isCompleteNigerianMsisdn("+2349154800783")).toBe(true);
    expect(isCompleteNigerianMsisdn("0915480078")).toBe(false);
    expect(isCompleteNigerianMsisdn("091548007831")).toBe(false);
  });
});
