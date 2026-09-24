import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  TIER2_IMAGE_FIELDS,
  TIER2_STEPS,
  buildTier2Documents,
  emptyTier2Draft,
  isTier2Complete,
  type CapturedImage,
  type Tier2Draft,
} from "@workspace/kyc-tier2";

const SRC = join(__dirname, "..");
const kycPage = readFileSync(join(SRC, "pages", "KYC.tsx"), "utf8");
const wizard = readFileSync(join(SRC, "features", "kyc", "Tier2Wizard.tsx"), "utf8");
const upload = readFileSync(join(SRC, "features", "kyc", "DocumentUpload.tsx"), "utf8");

const NOW = new Date("2026-08-18T12:00:00.000Z");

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
    postalCode: "101241",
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
    expect(kycPage).not.toMatch(/"\/api\/kyc\/nin",\s*\{\s*nin\s*\}/);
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
    expect(wizard).toContain("res.status === 202");
  });

  it("surfaces the missing-field list by name, in our own voice", () => {
    expect(wizard).toContain("missing");
    expect(wizard).toMatch(/We still need/i);
    expect(wizard).not.toMatch(/banking partner/i);
  });
});

describe("web Tier 2 is three steps", () => {
  it("exposes exactly three steps from the shared package", () => {
    expect(TIER2_STEPS.length).toBe(3);
    expect([...TIER2_STEPS]).toEqual(["identity", "selfie", "residence"]);
  });

  it("renders a branch for each of the three, and none for the two that were dropped", () => {
    for (const step of TIER2_STEPS) {
      expect(wizard, `step "${step}" must render`).toContain(`step === "${step}"`);
    }
    expect(wizard).not.toContain('step === "review"');
    expect(wizard).not.toContain('step === "declaration"');
    expect(wizard).not.toContain('step === "photos"');
  });

  it("draws the rail and the step counter from TIER2_STEPS, so it shows 3", () => {
    expect(wizard).toContain("TIER2_STEPS.map");
    expect(wizard).toContain("{TIER2_STEPS.length}");
    expect(wizard).not.toMatch(/Step \{stepNumber\(step\)\} of 5/);
  });

  it("puts each image on the step that owns it, per the shared map", () => {
    expect(wizard).toContain("TIER2_STEP_IMAGES.identity");
    expect(wizard).toContain("TIER2_STEP_IMAGES.selfie");
    expect(wizard).toContain("TIER2_STEP_IMAGES.residence");
    expect(wizard).not.toContain("TIER2_IMAGE_FIELDS.map");
  });

  it("keeps the PEP question on residence rather than giving it a screen", () => {
    const residence = wizard.slice(wizard.indexOf('step === "residence"'));
    expect(residence).toContain("PEP_OPTIONS.map");
    expect(residence).toContain('data-testid={`pep-${option.value}`}');
  });

  it("shows the summary immediately above the submit button", () => {
    const summaryAt = wizard.indexOf("<SubmitSummary");
    const submitAt = wizard.indexOf('data-testid="button-submit-tier2"');
    expect(summaryAt).toBeGreaterThan(-1);
    expect(submitAt).toBeGreaterThan(-1);
    expect(summaryAt).toBeLessThan(submitAt);
    const summary = wizard.slice(wizard.indexOf("function SubmitSummary"));
    expect(summary.slice(0, summary.indexOf("function SummaryRow"))).not.toContain("<Input");
  });

  it("submits from the last step, whichever step that is", () => {
    expect(wizard).toContain("step === TIER2_STEPS[TIER2_STEPS.length - 1]");
    expect(wizard).toContain("if (step === TIER2_STEPS[0])");
  });

  it("still gates submit on the whole bundle, not just the visible step", () => {
    expect(wizard).toContain("isTier2Complete(draft)");
    expect(wizard).toMatch(/if \(!complete\) \{\s*setShowErrors\(true\);/);
  });

  it("keeps the single back control introduced alongside this wizard", () => {
    expect(wizard).toContain("backRef.current = goBack");
    expect(wizard).not.toContain('data-testid="button-tier2-back"');
  });
});

describe("no mandatory field lost in the regrouping", () => {
  it("is incomplete when any single image is dropped", () => {
    for (const field of TIER2_IMAGE_FIELDS) {
      const draft = completeDraft();
      delete draft.images[field];
      expect(isTier2Complete(draft, NOW), `${field} must still be mandatory`).toBe(false);
    }
  });

  it("is incomplete when the PEP answer is lost with its old screen", () => {
    expect(isTier2Complete({ ...completeDraft(), pep: "" }, NOW)).toBe(false);
  });

  it("is incomplete when an address field is lost with the review gate", () => {
    expect(isTier2Complete({ ...completeDraft(), nearestLandmark: "" }, NOW)).toBe(false);
    expect(isTier2Complete({ ...completeDraft(), localGovernment: "" }, NOW)).toBe(false);
  });
});

describe("web image encoding matches mobile", () => {
  it("strips the data: URL prefix so both clients send raw base64", () => {
    expect(upload).toContain('replace(/^data:[^;]+;base64,/, "")');
  });

  it("re-encodes down the shared ladder until it fits 9PSB's character limit", () => {
    expect(upload).toContain("canvas");
    expect(upload).toContain("TIER2_COMPRESSION_LADDER");
    expect(upload).toContain("withinProviderImageLimit");
    expect(upload).not.toMatch(/const MAX_EDGE/);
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
    expect(docs.idExpiryDate).toBeUndefined();
  });
});

describe("web Tier 2 milestone states", () => {
  it("derives the Tier 2 row from the shared helper, not from ninVerified alone", () => {
    expect(kycPage).toContain("tier2MilestoneState");
    expect(kycPage).toContain("status={tier2State}");
    expect(kycPage).not.toMatch(/status=\{ninVerified \? "verified" : bvnVerified \? "action"/);
  });

  it("tells the customer a review is open, and why a decline happened", () => {
    expect(kycPage).toContain("Under review");
    expect(kycPage).toContain("kycRejectionReason");
  });

  it("renders every state the helper can return", () => {
    for (const state of ["verified", "pending", "rejected", "action", "locked"]) {
      expect(kycPage, `MilestoneRow must handle "${state}"`).toContain(`"${state}"`);
    }
  });

  it("keeps a pending Tier 2 non-interactive", () => {
    expect(kycPage).toMatch(/status === "action" \|\| status === "rejected"/);
  });

  it("leaves Tier 3 locked until Tier 2 is actually granted", () => {
    expect(kycPage).toMatch(/doc3Status === "action" \? \(ninVerified \|\| kycTier >= 2 \?/);
  });

  it("does NOT unlock Tier 3 for an upgrade that is merely submitted", () => {
    expect(kycPage).not.toMatch(/doc3Status === "action" \? \(identityStatus/);
    expect(kycPage).not.toMatch(/doc3Status === "action" \? \(kycStatusValue/);
  });
});

describe("shared milestone helper", () => {
  it("separates pending, rejected and verified", async () => {
    const { tier2MilestoneState } = await import("@workspace/kyc-tier2");
    expect(tier2MilestoneState({ kycTier: 0 })).toBe("locked");
    expect(tier2MilestoneState({ kycTier: 1 })).toBe("action");
    expect(tier2MilestoneState({ kycTier: 1, identityStatus: "PENDING" })).toBe("pending");
    expect(tier2MilestoneState({ kycTier: 1, identityStatus: "FAILED" })).toBe("rejected");
    expect(tier2MilestoneState({ kycTier: 2 })).toBe("verified");
  });
});
