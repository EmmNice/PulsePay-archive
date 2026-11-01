import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { toPsbIdDate, parsePsbUpgradedTier } from "../psb-format.js";

const ROOT = join(__dirname, "..", "..");
const collection = JSON.parse(
  readFileSync(join(ROOT, "docs", "9psb-waas.postman.json"), "utf8"),
);
const adapter = readFileSync(
  join(ROOT, "src", "payment", "adapters", "PsbAdapter.ts"),
  "utf8",
);

function findRequest(name: string): any {
  let hit: any = null;
  const walk = (items: any[]) => {
    for (const it of items ?? []) {
      if (it.item) walk(it.item);
      else if (it.request && it.name?.toLowerCase().trim() === name) hit = it;
    }
  };
  walk(collection.item);
  return hit;
}

describe("wallet_upgrade request body matches the provider collection", () => {
  const upgrade = findRequest("wallet upgrade");

  it("is present in the collection at the path we call", () => {
    expect(upgrade).toBeTruthy();
    const url = upgrade.request.url?.raw ?? upgrade.request.url;
    expect(String(url)).toContain("/api/v1/wallet_upgrade");
  });

  const bodyKeys = (() => {
    const raw = findRequest("wallet upgrade")?.request?.body?.raw ?? "{}";
    return Object.keys(JSON.parse(raw));
  })();

  it("includes channelType — it is NOT our invention", () => {
    expect(bodyKeys).toContain("channelType");
    expect(adapter).toMatch(/channelType.{0,80}IS part of the provider's contract/is);
  });

  it("every field the adapter sends exists in the provider's body", () => {
    const sent = [
      "accountNumber", "bvn", "nin", "accountName", "channelType", "phoneNumber",
      "tier", "email", "userPhoto", "idType", "idNumber", "idIssueDate",
      "idExpiryDate", "idCardFront", "idCardBack", "houseNumber", "streetName",
      "state", "city", "localGovernment", "pep", "customerSignature",
      "utilityBill", "nearestLandmark", "placeOfBirth", "proofOfAddressVerification",
    ];
    for (const field of sent) {
      expect(bodyKeys, `${field} must exist in the provider contract`).toContain(field);
    }
  });

  it("normalises the document dates before sending them", () => {
    expect(adapter).toContain("toPsbIdDate(d.idIssueDate");
    expect(adapter).toContain("toPsbIdDate(d.idExpiryDate");
    expect(adapter).not.toMatch(/idIssueDate:\s*d\.idIssueDate/);
    expect(adapter).not.toMatch(/idExpiryDate:\s*d\.idExpiryDate/);
  });
});

describe("toPsbIdDate", () => {
  it("passes through a valid ISO date", () => {
    expect(toPsbIdDate("2020-01-15")).toBe("2020-01-15");
  });

  it("converts the dd/MM/yyyy convention used elsewhere in the API", () => {
    expect(toPsbIdDate("15/01/2020")).toBe("2020-01-15");
  });

  it("discards a time component", () => {
    expect(toPsbIdDate("2020-01-15T09:30:00.000Z")).toBe("2020-01-15");
  });

  it("rejects an absent date, naming the field", () => {
    expect(() => toPsbIdDate("", "idIssueDate")).toThrow(/idIssueDate is required/);
    expect(() => toPsbIdDate(null, "idExpiryDate")).toThrow(/idExpiryDate is required/);
  });

  it("rejects an impossible calendar date rather than forwarding it", () => {
    expect(() => toPsbIdDate("2021-02-31")).toThrow(/not a valid calendar date/);
  });

  it("rejects a format the provider would not understand", () => {
    for (const bad of ["12/2020", "Jan 2020", "20-01-15", "2020/01/15"]) {
      expect(() => toPsbIdDate(bad), bad).toThrow();
    }
  });
});

describe("endpoints we call exist in the collection", () => {
  it("identity initiate and verify-otp paths match", () => {
    expect(String(findRequest("initiate validation identity").request.url.raw)).toContain(
      "/api/v1/identity/initiate",
    );
    expect(String(findRequest("otp validation").request.url.raw)).toContain(
      "/api/v1/identity/verify-otp",
    );
  });

  it("upgrade_status exists — it is how a stuck upgrade is confirmed", () => {
    expect(String(findRequest("upgrade status").request.url.raw)).toContain(
      "/api/v1/upgrade_status",
    );
  });
});

describe("psb-waas URL composition", () => {
  const source = readFileSync(join(ROOT, "src", "psb-waas.ts"), "utf8");

  it("no fetch composes a base URL without the /waas segment", () => {
    const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const offenders = [...code.matchAll(/\$\{psbBaseUrl\(\)\}(\/[A-Za-z0-9_.-]*)/g)]
      .map((m) => m[1])
      .filter((seg) => !/^\/waas$/i.test(seg));

    expect(
      offenders,
      `These paths are missing the /waas prefix and will 404:\n  ${offenders.join("\n  ")}`,
    ).toEqual([]);
  });

  it("strips a trailing /waas from the configured base URL", () => {
    expect(source).toMatch(/replace\(\/\\\/waas\\\/\*\$\/i, ""\)/);
  });

  it("keeps the corporate endpoints on the same root as the rest of WaaS", () => {
    for (const p of [
      "/waas/api/v1/corporates/submit",
      "/waas/api/v1/corporates/update",
      "/waas/api/v1/corporates/status",
      "/waas/api/v1/walletUpgrade-tier3-multipart",
      "/waas/wallet_upgrade_file_upload",
    ]) {
      expect(source, `${p} must be the composed path`).toContain(p);
    }
  });
});

describe("wallet_upgrade submit is PENDING, not SUCCESS", () => {
  const source = readFileSync(
    join(ROOT, "src", "payment", "adapters", "PsbAdapter.ts"),
    "utf8",
  );

  it("requires an explicit completion signal before reporting SUCCESS", () => {
    expect(source).toMatch(/completed\|approved\|upgraded/);
    expect(source).not.toMatch(/status === "SUCCESS" \? "SUCCESS" :/);
  });

  it("documents the observed provider response", () => {
    expect(source).toContain("Wallet Upgrade request Submitted!");
    expect(source).toContain("Your request is now under review");
  });

  const normalise = (res: any): "SUCCESS" | "PENDING" | "FAILED" => {
    const status = String(res?.status ?? "").toUpperCase();
    const detail = `${res?.data?.message ?? ""} ${res?.data?.status ?? ""}`.toLowerCase();
    const completed = /\b(completed|approved|upgraded)\b/.test(detail);
    return status === "FAILED" ? "FAILED" : completed ? "SUCCESS" : "PENDING";
  };

  it("maps the captured submit response to PENDING", () => {
    expect(
      normalise({
        status: "SUCCESS",
        message: "Wallet Upgrade request Submitted!",
        data: { message: "Your request is now under review", status: "Successful" },
      }),
    ).toBe("PENDING");
  });

  it("maps a completed upgrade to SUCCESS", () => {
    expect(
      normalise({ status: "SUCCESS", data: { message: "Completed", status: "Successful" } }),
    ).toBe("SUCCESS");
    expect(
      normalise({ status: "SUCCESS", data: { message: "Upgrade approved", status: "Successful" } }),
    ).toBe("SUCCESS");
  });

  it("still maps an explicit failure to FAILED", () => {
    expect(
      normalise({ status: "FAILED", message: "Request Failed", data: { status: "Failed" } }),
    ).toBe("FAILED");
  });

  it("treats an unrecognised reply as PENDING rather than granting a tier", () => {
    expect(normalise({ status: "WEIRD", data: {} })).toBe("PENDING");
    expect(normalise({})).toBe("PENDING");
  });
});

describe("the tier reported in an approval message", () => {
  it("reads the tier out of 9PSB's documented wording", () => {
    expect(parsePsbUpgradedTier("Account upgraded to tier2")).toBe(2);
    expect(parsePsbUpgradedTier("Account upgraded to tier3")).toBe(3);
  });

  it("tolerates spacing and casing the provider might vary", () => {
    expect(parsePsbUpgradedTier("Account upgraded to Tier 2")).toBe(2);
    expect(parsePsbUpgradedTier("ACCOUNT UPGRADED TO TIER3")).toBe(3);
    expect(parsePsbUpgradedTier("upgraded to tier  3 successfully")).toBe(3);
  });

  it("returns null for their literal placeholder", () => {
    expect(parsePsbUpgradedTier("Account upgraded to tierX")).toBeNull();
  });

  it("refuses a tier outside our scheme instead of clamping it", () => {
    expect(parsePsbUpgradedTier("Account upgraded to tier9")).toBeNull();
    expect(parsePsbUpgradedTier("Account upgraded to tier 27")).toBeNull();
    expect(parsePsbUpgradedTier("Account upgraded to tier1")).toBeNull();
    expect(parsePsbUpgradedTier("Account upgraded to tier0")).toBeNull();
  });

  it("returns null for absent, empty or unrelated messages", () => {
    expect(parsePsbUpgradedTier(null)).toBeNull();
    expect(parsePsbUpgradedTier(undefined)).toBeNull();
    expect(parsePsbUpgradedTier("")).toBeNull();
    expect(parsePsbUpgradedTier("Completed")).toBeNull();
    expect(parsePsbUpgradedTier("Reason for the decline....")).toBeNull();
  });
});
