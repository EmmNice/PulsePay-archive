/**
 * Every status Swerv actually sends must resolve to something.
 *
 * ## The gap this closes
 *
 * Swerv confirmed their card status ladder in writing on 2026-09-04:
 *
 *     PENDING → APPROVED → (ACTIVE | FAILED) → (FREEZE | TERMINATE)
 *
 * Of those six, only `ACTIVE` was recognised. The other five normalised to `null`, and `null`
 * means "unknown — never guess", which is the right policy reached from the wrong input: instead
 * of refusing a dubious value, we were refusing the provider's own vocabulary.
 *
 * The two that mattered are the terminal pair. Note the imperative mood — Swerv sends `FREEZE`
 * and `TERMINATE`, and our sets held only `frozen` and `terminated`. So a card the issuer had
 * frozen or destroyed kept whatever status PulsePay last believed, which for a working card is
 * `active`. **A terminated card went on reading as active and spendable**: shown to the customer,
 * offered for payment, and failing at the network every time with nothing we could tell them.
 *
 * ## Why this test is written against the vocabulary rather than the code
 *
 * The list below is the provider's contract, quoted from their answer, not a restatement of what
 * our sets happen to contain. That is the point — a test built from our own constants would have
 * passed before the fix. If Swerv extends the ladder, this file is where it should fail.
 */
import { describe, expect, it } from "vitest";

import {
  classifyProviderIssuanceStatus,
  normalizeProviderCardStatus,
} from "../status";

/** Swerv's ladder, exactly as they spell it. */
const SWERV_LADDER = ["PENDING", "APPROVED", "ACTIVE", "FAILED", "FREEZE", "TERMINATE"] as const;

describe("every status Swerv sends is understood by one classifier or the other", () => {
  it.each(SWERV_LADDER)("%s resolves", (status) => {
    /*
     * The property that was broken. Each value must be recognised by the settled normaliser or
     * by the issuance classifier — silence from both is the bug.
     */
    const settled = normalizeProviderCardStatus(status);
    const stage = classifyProviderIssuanceStatus(status);
    expect(
      settled !== null || stage !== null,
      `${status} is unrecognised by both classifiers — the card's state would go unchanged`,
    ).toBe(true);
  });
});

describe("the terminal pair, which is what made this urgent", () => {
  it("FREEZE freezes the card", () => {
    // Was null. A card frozen by the issuer kept reading active.
    expect(normalizeProviderCardStatus("FREEZE")).toBe("frozen");
  });

  it("TERMINATE terminates the card", () => {
    /*
     * Was null, and this is the dangerous one: a destroyed card presented to the customer as
     * active and spendable.
     */
    expect(normalizeProviderCardStatus("TERMINATE")).toBe("terminated");
  });

  it("still accepts the past-participle spellings it always did", () => {
    // The fix adds vocabulary; it must not remove any.
    expect(normalizeProviderCardStatus("FROZEN")).toBe("frozen");
    expect(normalizeProviderCardStatus("TERMINATED")).toBe("terminated");
  });

  it("tolerates the separators and casing a provider might vary", () => {
    for (const v of ["freeze", "  FREEZE ", "Freeze", "TERMINATE", "terminate"]) {
      expect(normalizeProviderCardStatus(v)).not.toBeNull();
    }
  });
});

describe("the issuance ladder is not mistaken for a settled state", () => {
  it("APPROVED is NOT active", () => {
    /*
     * The subtlest trap in the ladder. `APPROVED` sounds like success and is the step BEFORE
     * `ACTIVE` — the card cannot be spent on yet. Mapping it to active would hand the customer a
     * card number that does not work, and every decline would look like our fault.
     */
    expect(normalizeProviderCardStatus("APPROVED")).toBeNull();
    expect(classifyProviderIssuanceStatus("APPROVED")).toBe("provisioning");
  });

  it("PENDING is provisioning, not a settled state", () => {
    expect(normalizeProviderCardStatus("PENDING")).toBeNull();
    expect(classifyProviderIssuanceStatus("PENDING")).toBe("provisioning");
  });

  it("FAILED is its own outcome and NOT terminated", () => {
    /*
     * A card that never existed is not a card that was destroyed. The remedies differ — one is
     * "retry issuance", the other is "it is gone" — so folding them together would either offer a
     * pointless retry on a dead card or hide a recoverable failure.
     */
    expect(classifyProviderIssuanceStatus("FAILED")).toBe("failed");
    expect(normalizeProviderCardStatus("FAILED")).toBeNull();
  });

  it("reports a fully issued card as issued, whatever its settled state", () => {
    for (const v of ["ACTIVE", "FREEZE", "TERMINATE"]) {
      expect(classifyProviderIssuanceStatus(v)).toBe("issued");
    }
  });
});

describe("it still refuses to guess", () => {
  it.each(["", "  ", "banana", "PARTIALLY_ACTIVE", "unknown"])(
    "returns null for %o rather than inventing a state",
    (v) => {
      expect(normalizeProviderCardStatus(v)).toBeNull();
      expect(classifyProviderIssuanceStatus(v)).toBeNull();
    },
  );

  it.each([null, undefined, 42, {}, []])("returns null for the non-string %o", (v) => {
    expect(normalizeProviderCardStatus(v)).toBeNull();
    expect(classifyProviderIssuanceStatus(v)).toBeNull();
  });
});
