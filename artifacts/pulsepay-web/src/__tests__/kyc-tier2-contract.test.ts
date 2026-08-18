import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  TIER2_IMAGE_FIELDS,
  buildTier2Documents,
  emptyTier2Draft,
  isTier2Complete,
  type CapturedImage,
  type Tier2Draft,
} from "@workspace/kyc-tier2";

/**
 * Tier 2 regression guards.
 *
 * The original defect: this page posted `{ nin }` to /api/kyc/nin while
 * `PsbAdapter.upgradeWalletTier` required a fourteen-field, five-image bundle. The
 * adapter rejected the call locally on every attempt, so NIN verification appeared
 * to be "broken at 9PSB" when in fact the request never left our own server.
 *
 * These tests are source-level on purpose. The failure mode is not a wrong value
 * inside a function — it is a client that stops sending a whole section of the
 * payload — and that is only visible by looking at what the page actually posts.
 */

const SRC = join(__dirname, "..");
const kycPage = readFileSync(join(SRC, "pages", "KYC.tsx"), "utf8");
const wizard = readFileSync(join(SRC, "features", "kyc", "Tier2Wizard.tsx"), "utf8");
const upload = readFileSync(join(SRC, "features", "kyc", "DocumentUpload.tsx"), "utf8");

const img = (bytes = 1000): CapturedImage => ({ uri: "data:image/jpeg;base64,AAAA", base64: "AAAA", bytes });

function completeDraft(): Tier2Draft {
  return {
    ...emptyTier2Draft("1"),
    idNumber: "12345678901",
    idIssueDate: "2020-01-15",
    houseNumber: "14B",
    streetName: "Adeola Odeku Street",
    nearestLandmark: "Opposite Zenith Bank",
    city: "Victoria Island",
    state: "Lagos",
    localGovernment: "Eti Osa",
    pep: "false",
    images: {
      userPhoto: img(),
      idCardFront: img(),
      idCardBack: img(),
      customerSignature: img(),
      utilityBill: img(),
    },
  };
}

describe("web Tier 2 submission", () => {
  it("no longer posts a bare NIN to /api/kyc/nin", () => {
    // The exact shape of the bug. If this string comes back, Tier 2 is broken again.
    expect(kycPage).not.toMatch(/"\/api\/kyc\/nin",\s*\{\s*nin\s*\}/);
    // The declaration, not the word — the file explains in prose why it is gone.
    expect(kycPage).not.toMatch(/const\s+ninMutation\s*=/);
    expect(kycPage).not.toMatch(/ninMutation\.(mutate|isPending)/);
  });

  it("routes Tier 2 through the shared wizard", () => {
    expect(kycPage).toContain("Tier2Wizard");
  });

  it("sends the document bundle built by the shared package", () => {
    expect(wizard).toContain('apiRequest("POST", "/api/kyc/nin"');
    expect(wizard).toContain("documents: buildTier2Documents(draft)");
    expect(wizard).toContain("@workspace/kyc-tier2");
  });

  it("treats 202 as pending rather than success", () => {
    // A 202 means 9PSB accepted but has not settled; the §9b webhook decides.
    expect(wizard).toContain("res.status === 202");
  });

  it("surfaces the provider's missing-field list by name", () => {
    expect(wizard).toContain("missing");
    expect(wizard).toMatch(/still needs/i);
  });
});

describe("web image encoding matches mobile", () => {
  it("strips the data: URL prefix so both clients send raw base64", () => {
    // expo-image-picker returns raw base64; a data: prefix from the browser would
    // be a silent cross-client difference that only 9PSB would notice.
    expect(upload).toContain('replace(/^data:[^;]+;base64,/, "")');
  });

  it("downscales before encoding, to fit five images in one 12mb body", () => {
    expect(upload).toContain("canvas");
    expect(upload).toMatch(/MAX_EDGE/);
  });
});

describe("shared bundle logic is reachable from the web app", () => {
  it("exports the five base64 image fields", () => {
    expect([...TIER2_IMAGE_FIELDS]).toEqual([
      "userPhoto",
      "idCardFront",
      "idCardBack",
      "customerSignature",
      "utilityBill",
    ]);
  });

  it("builds a complete payload from a filled draft", () => {
    const draft = completeDraft();
    expect(isTier2Complete(draft, new Date("2026-08-18T12:00:00Z"))).toBe(true);
    const docs = buildTier2Documents(draft);
    expect(docs.userPhoto).toBe("AAAA");
    expect(docs.localGovernment).toBe("Eti Osa");
    expect(docs.pep).toBe("false");
    // NIN does not expire, so no expiry is sent for idType 1.
    expect(docs.idExpiryDate).toBeUndefined();
  });
});
