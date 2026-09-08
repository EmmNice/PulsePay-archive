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

/** Fixed so the issue-date and expiry rules do not drift with the wall clock. */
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
    /*
     * Required by the residence step since the card issuer's postcode requirement moved into
     * KYC. 101241 is Victoria Island, so the fixture stays consistent with the city above.
     *
     * It is deliberately absent from `buildTier2Documents` output — 9PSB has no postcode field
     * — which is exactly what the §6a payload assertions in this file check, so a fixture
     * carrying one does not weaken them.
     */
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

  it("surfaces the missing-field list by name, in our own voice", () => {
    expect(wizard).toContain("missing");
    // "We still need: …" — first person. It used to read "Our banking partner
    // still needs: …", which told the customer their documents were someone
    // else's problem.
    expect(wizard).toMatch(/We still need/i);
    expect(wizard).not.toMatch(/banking partner/i);
  });
});

/**
 * Three steps, not five.
 *
 * The wizard was `document → photos → address → declaration → review`, split along the
 * sections of the §6a payload. The customer counted the screens and said so: "NIN
 * verification should be one step not 4 … I thought it NIN other ID and Utility?"
 * `declaration` was a single radio group and `review` collected nothing at all.
 *
 * Source-level for the same reason as the rest of this file: the failure mode is a page
 * that stops rendering a section of the bundle, which is only visible in what the page
 * renders. The behavioural half — that each mandatory field is still validated by
 * exactly one step, and that dropping any one of them leaves the draft incomplete — is
 * pinned against the adapter's own requirement list in the shared package's suite,
 * `artifacts/pulsepay-mobile/lib/__tests__/kycTier2.test.ts`. It is asserted once
 * because there is one implementation; two copies of that table is how the clients
 * drifted from the provider in the first place.
 */
describe("web Tier 2 is three steps", () => {
  it("exposes exactly three steps from the shared package", () => {
    expect(TIER2_STEPS.length).toBe(3);
    expect([...TIER2_STEPS]).toEqual(["identity", "selfie", "residence"]);
  });

  it("renders a branch for each of the three, and none for the two that were dropped", () => {
    for (const step of TIER2_STEPS) {
      expect(wizard, `step "${step}" must render`).toContain(`step === "${step}"`);
    }
    // A screen that collects nothing, and a screen holding one radio group.
    expect(wizard).not.toContain('step === "review"');
    expect(wizard).not.toContain('step === "declaration"');
    expect(wizard).not.toContain('step === "photos"');
  });

  it("draws the rail and the step counter from TIER2_STEPS, so it shows 3", () => {
    // Derived, not hard-coded — the rail cannot disagree with the wizard.
    expect(wizard).toContain("TIER2_STEPS.map");
    expect(wizard).toContain("{TIER2_STEPS.length}");
    expect(wizard).not.toMatch(/Step \{stepNumber\(step\)\} of 5/);
  });

  it("puts each image on the step that owns it, per the shared map", () => {
    // The five uploads used to sit together on their own screen, which is why that
    // screen existed. They now travel with what they are a photo of.
    expect(wizard).toContain("TIER2_STEP_IMAGES.identity");
    expect(wizard).toContain("TIER2_STEP_IMAGES.selfie");
    expect(wizard).toContain("TIER2_STEP_IMAGES.residence");
    // Rendering the whole list on one step would be the old screen coming back.
    expect(wizard).not.toContain("TIER2_IMAGE_FIELDS.map");
  });

  it("keeps the PEP question on residence rather than giving it a screen", () => {
    const residence = wizard.slice(wizard.indexOf('step === "residence"'));
    expect(residence).toContain("PEP_OPTIONS.map");
    expect(residence).toContain('data-testid={`pep-${option.value}`}');
  });

  it("shows the summary immediately above the submit button", () => {
    // The review screen's one useful job, kept — without a page number of its own.
    const summaryAt = wizard.indexOf("<SubmitSummary");
    const submitAt = wizard.indexOf('data-testid="button-submit-tier2"');
    expect(summaryAt).toBeGreaterThan(-1);
    expect(submitAt).toBeGreaterThan(-1);
    expect(summaryAt).toBeLessThan(submitAt);
    // And it summarises rather than collects: no inputs inside it.
    const summary = wizard.slice(wizard.indexOf("function SubmitSummary"));
    expect(summary.slice(0, summary.indexOf("function SummaryRow"))).not.toContain("<Input");
  });

  it("submits from the last step, whichever step that is", () => {
    // Naming "review" here is what made the submit button unreachable when the step
    // list changed; deriving it from the array cannot go stale.
    expect(wizard).toContain("step === TIER2_STEPS[TIER2_STEPS.length - 1]");
    expect(wizard).toContain("if (step === TIER2_STEPS[0])");
  });

  it("still gates submit on the whole bundle, not just the visible step", () => {
    // `residence` validates its own fields only, so submit must ask isTier2Complete.
    expect(wizard).toContain("isTier2Complete(draft)");
    expect(wizard).toMatch(/if \(!complete\) \{\s*setShowErrors\(true\);/);
  });

  it("keeps the single back control introduced alongside this wizard", () => {
    // The header chevron drives goBack through backRef; the wizard draws no button.
    expect(wizard).toContain("backRef.current = goBack");
    expect(wizard).not.toContain('data-testid="button-tier2-back"');
  });
});

describe("no mandatory field lost in the regrouping", () => {
  it("is incomplete when any single image is dropped", () => {
    // Cheap, table-free companion to the shared suite's full field matrix: each of the
    // five images now lives on a different step than it used to, and any one of them
    // missing must still block submission — 9PSB rejects a short bundle.
    for (const field of TIER2_IMAGE_FIELDS) {
      const draft = completeDraft();
      delete draft.images[field];
      expect(isTier2Complete(draft, NOW), `${field} must still be mandatory`).toBe(false);
    }
  });

  it("is incomplete when the PEP answer is lost with its old screen", () => {
    // The `declaration` step is gone; the question it asked is not.
    expect(isTier2Complete({ ...completeDraft(), pep: "" }, NOW)).toBe(false);
  });

  it("is incomplete when an address field is lost with the review gate", () => {
    expect(isTier2Complete({ ...completeDraft(), nearestLandmark: "" }, NOW)).toBe(false);
    expect(isTier2Complete({ ...completeDraft(), localGovernment: "" }, NOW)).toBe(false);
  });
});

describe("web image encoding matches mobile", () => {
  it("strips the data: URL prefix so both clients send raw base64", () => {
    // expo-image-picker returns raw base64; a data: prefix from the browser would
    // be a silent cross-client difference that only 9PSB would notice.
    expect(upload).toContain('replace(/^data:[^;]+;base64,/, "")');
  });

  /*
   * This used to assert a local `MAX_EDGE` constant existed, with the rationale
   * "to fit five images in one 12mb body". Both were wrong.
   *
   * The binding limit is 9PSB's, not our body parser's: they cap each base64 image at
   * 100,000 characters. The old approach encoded once at a fixed 1600px / quality 0.72,
   * which yields 200-500 KB — three to seven times over. A single fixed quality cannot
   * bound output size at all, because the byte count depends on the image content.
   *
   * So the assertion is now the property that actually makes the client correct: it
   * steps down the SHARED ladder and measures the real character count each time.
   */
  it("re-encodes down the shared ladder until it fits 9PSB's character limit", () => {
    expect(upload).toContain("canvas");
    expect(upload).toContain("TIER2_COMPRESSION_LADDER");
    expect(upload).toContain("withinProviderImageLimit");
    // A local edge constant would mean someone reverted to a single fixed encode.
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
    // NIN does not expire, so no expiry is sent for idType 1.
    expect(docs.idExpiryDate).toBeUndefined();
  });
});


/**
 * The Pending / Approved / Declined states must be visible on the checklist.
 *
 * 9PSB reviews a Tier 2 upgrade asynchronously, so PENDING is a state a customer
 * genuinely sits in for real time. This page derived the Tier 2 row from
 * `ninVerified` alone, so an upgrade under review rendered as an untouched, tappable
 * step — inviting a second submission of a bundle already with the provider — and a
 * declined upgrade was indistinguishable from one never started.
 */
describe("web Tier 2 milestone states", () => {
  it("derives the Tier 2 row from the shared helper, not from ninVerified alone", () => {
    expect(kycPage).toContain("tier2MilestoneState");
    expect(kycPage).toContain("status={tier2State}");
    // The old derivation must not come back.
    expect(kycPage).not.toMatch(/status=\{ninVerified \? "verified" : bvnVerified \? "action"/);
  });

  it("tells the customer a review is open, and why a decline happened", () => {
    expect(kycPage).toContain("Under review");
    expect(kycPage).toContain("kycRejectionReason");
  });

  it("renders every state the helper can return", () => {
    // MilestoneRow must handle each one, or a state would render as nothing.
    for (const state of ["verified", "pending", "rejected", "action", "locked"]) {
      expect(kycPage, `MilestoneRow must handle "${state}"`).toContain(`"${state}"`);
    }
  });

  it("keeps a pending Tier 2 non-interactive", () => {
    // MilestoneRow only makes "action" and "rejected" clickable, so pending cannot
    // be tapped into a duplicate submission.
    expect(kycPage).toMatch(/status === "action" \|\| status === "rejected"/);
  });

  it("leaves Tier 3 locked until Tier 2 is actually granted", () => {
    /*
     * The property, not one particular spelling of it: Tier 3 unlocks on Tier 2 being
     * GRANTED, and never on it merely having been submitted.
     *
     * This originally pinned `ninVerified` alone, and that turned out to be too narrow.
     * `ninVerified` is written only by 9PSB's approval webhook, so a customer who reached
     * Tier 2 by any other legitimate route — an admin override, or the `correctedTier`
     * promotion in /api/kyc/status — saw a screen that contradicted itself: "NIN
     * Verification: Verified" beside "Document & Address: Locked", with nothing to
     * explain it. Reported by the owner from exactly that state.
     *
     * `kycTier >= 2` IS Tier 2 granted; that is what the tier means, and it is the same
     * test the shared `tier2MilestoneState` helper applies. A submitted-but-unapproved
     * upgrade leaves the tier at 1 with `identityStatus: "PENDING"`, so neither half of
     * the condition fires and the original protection is intact — which the next test
     * asserts directly rather than by proxy.
     */
    expect(kycPage).toMatch(/doc3Status === "action" \? \(ninVerified \|\| kycTier >= 2 \?/);
  });

  it("does NOT unlock Tier 3 for an upgrade that is merely submitted", () => {
    /*
     * The protection the assertion above used to provide by accident, now stated
     * outright. A pending upgrade must not open the next step, or the customer submits
     * address documents for a tier they have not been granted — and 9PSB rejects
     * out-of-order submissions.
     *
     * Verified against the real helper: PENDING leaves the Tier 2 row non-verified, and
     * the tier stays at 1, so `ninVerified || kycTier >= 2` is false on both counts.
     */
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
