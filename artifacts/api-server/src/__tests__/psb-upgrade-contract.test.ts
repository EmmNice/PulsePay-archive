import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { toPsbIdDate, parsePsbUpgradedTier } from "../psb-format.js";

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


/**
 * URL composition.
 *
 * `waasRequest` prefixes `/waas` for the ~19 endpoints that go through it — a fix
 * made after all of them 404'd without it. But six endpoints call `fetch` directly
 * and bypass that helper, and five of those were still composing a bare
 * `${psbBaseUrl()}/api/v1/...`: the Tier 3 multipart upload, the Tier 3 file upload,
 * and all three corporate endpoints. They would 404 in exactly the same way, and
 * silently, because none of them is on a frequently-walked path.
 *
 * The provider's collection settles it: `wallet_upgrade` is
 * `{{baseUrl}}/api/v1/wallet_upgrade` and reaching it demonstrably requires
 * `${host}/waas/api/v1/wallet_upgrade`, so `{{baseUrl}}` contains `/waas` and every
 * sibling path rooted at `{{baseUrl}}` needs it too.
 */
describe("psb-waas URL composition", () => {
  const source = readFileSync(join(ROOT, "src", "psb-waas.ts"), "utf8");

  it("no fetch composes a base URL without the /waas segment", () => {
    /*
     * Matches `${psbBaseUrl()}/…` where the next segment is not `waas`. Comments are
     * stripped first so the prose explaining this rule cannot trip it.
     */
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
    // An operator pasting 9PSB's own {{baseUrl}} verbatim must not produce /waas/waas.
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


/**
 * Submit-vs-completion, pinned to a real sandbox response.
 *
 * Captured 2026-08-18 from the 9PSB sandbox (http://102.216.128.75:9090) via
 * scripts/psb-tier2-diff.ts, sending a full §6a bundle for a tenant-owned wallet:
 *
 *   HTTP 200
 *   { status: "SUCCESS", message: "Wallet Upgrade request Submitted!",
 *     data: { message: "Your request is now under review", status: "Successful" } }
 *
 * and `upgrade_status` for the same account immediately afterwards:
 *
 *   { status: "SUCCESS", message: "Status request successful",
 *     data: { message: "Pending", status: "Successful" } }
 *
 * The provider's top-level SUCCESS means "accepted", not "upgraded". The caller
 * grants kycTier 2 on SUCCESS, so mapping acceptance to SUCCESS handed out Tier 2
 * limits on an unapproved KYC upgrade.
 */
describe("wallet_upgrade submit is PENDING, not SUCCESS", () => {
  const source = readFileSync(
    join(ROOT, "src", "payment", "adapters", "PsbAdapter.ts"),
    "utf8",
  );

  it("requires an explicit completion signal before reporting SUCCESS", () => {
    expect(source).toMatch(/completed\|approved\|upgraded/);
    // The old unconditional mapping must not come back.
    expect(source).not.toMatch(/status === "SUCCESS" \? "SUCCESS" :/);
  });

  it("documents the observed provider response", () => {
    expect(source).toContain("Wallet Upgrade request Submitted!");
    expect(source).toContain("Your request is now under review");
  });

  /**
   * The normalisation rule, applied to the real payloads. Kept in lockstep with the
   * adapter by the assertions above rather than by importing it — the adapter needs
   * live credentials at module scope, which a unit test must not require.
   */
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


/**
 * The tier stated in 9PSB's approval message.
 *
 * 9PSB supplied their §9b bodies. The approval carries the granted tier in prose:
 *
 *   { "accountNumber": "1100068645",
 *     "status": "Completed",
 *     "message": "Account upgraded to tierX" }
 *
 * `applyAccountUpgrade` hardcoded a Tier 2 grant. `wallet_upgrade` also serves Tier 3
 * — 9PSB's own sample sends `"tier": "3"` alongside `proofOfAddressVerification` — so
 * an approved Tier 3 review would have been written down as Tier 2, capping a customer
 * who had passed the harder check. These pin the parse and, more importantly, the
 * refusal to invent a tier from a message that does not clearly state one.
 */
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
    // "tierX" is the placeholder in the integration note, not a real tier. Reading it
    // as a tier would be inventing one.
    expect(parsePsbUpgradedTier("Account upgraded to tierX")).toBeNull();
  });

  it("refuses a tier outside our scheme instead of clamping it", () => {
    /*
     * Only 2 and 3 can match, so an out-of-range value yields null and the caller
     * applies its documented default. There is deliberately no clamp to drift out of
     * step with TIER_LIMITS.
     */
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
    // A decline reason must never be read as a tier grant.
    expect(parsePsbUpgradedTier("Reason for the decline....")).toBeNull();
  });
});
