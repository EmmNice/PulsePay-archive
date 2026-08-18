import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { toPsbIdDate } from "../psb-format.js";

/**
 * Tier 2 upgrade contract, checked against 9PSB's own Postman collection.
 *
 * `docs/9psb-waas.postman.json` is the provider's published collection ("WALLET AS
 * A SERVICE - BUEZ Final"), committed verbatim so this can be verified in CI rather
 * than from a link in a chat. Two defects motivated these tests:
 *
 *  1. A comment in PsbAdapter asserted that `channelType` was "our own invention"
 *     and named it as the first suspect when Tier 2 failed. The collection lists it
 *     in the wallet_upgrade body. Wrong comments about a provider contract are
 *     worse than no comment, because they misdirect the next person debugging.
 *
 *  2. `idIssueDate` / `idExpiryDate` reached the provider with no validation at
 *     all, while every other 9PSB date went through a converter.
 */

const ROOT = join(__dirname, "..", "..");
const collection = JSON.parse(
  readFileSync(join(ROOT, "docs", "9psb-waas.postman.json"), "utf8"),
);
const adapter = readFileSync(
  join(ROOT, "src", "payment", "adapters", "PsbAdapter.ts"),
  "utf8",
);

/** Find a request by its name in the collection tree. */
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
    /*
     * The adapter must state that it is part of the contract. A negative match on
     * the old wording is not used here: the comment legitimately quotes the wrong
     * claim in order to correct it, and a test that forbids describing a past
     * mistake would push that history out of the code.
     */
    expect(adapter).toMatch(/channelType.{0,80}IS part of the provider's contract/s);
  });

  it("every field the adapter sends exists in the provider's body", () => {
    // Guards against inventing a parameter: 9PSB answers unexpected parameters
    // with code 96, which is indistinguishable from a bad value.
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
    // The raw passthrough must not return.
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
