import { describe, expect, it } from "vitest";

import {
  attributeRail,
  attributionConflict,
  describeReference,
} from "../providerAttribution.js";

describe("attributing a ledger row to a provider", () => {
  describe("bills — the provider is stored on the row", () => {
    it("reads 9PSB from bill_provider and calls it proven", () => {
      const a = attributeRail({ type: "airtime", billProvider: "psb" });
      expect(a.rail).toBe("9PSB");
      expect(a.confidence).toBe("proven");
      expect(a.basis).toContain("bill_provider");
    });

    it("reads VTpass, and normalises the stored slug to the name people use", () => {
      expect(attributeRail({ type: "data", billProvider: "vtpass" }).rail).toBe("VTpass");
    });

    it("refuses to guess a bill's provider when the column is empty", () => {
      const a = attributeRail({ type: "electricity", billProvider: null });
      expect(a.rail).toBe("Unknown");
      expect(a.confidence).toBe("unknown");
      expect(a.basis).toMatch(/9PSB or.*VTpass/i);
    });

    it("covers all four bill types", () => {
      for (const type of ["airtime", "data", "electricity", "cable"]) {
        expect(attributeRail({ type, billProvider: "psb" }).rail, type).toBe("9PSB");
      }
    });
  });

  describe("card operations — the issuer is stored on the card", () => {
    it("reads the issuer from virtual_cards.provider and calls it proven", () => {
      const a = attributeRail({ type: "card_funding", cardProvider: "swerv" });
      expect(a.rail).toBe("Swerv");
      expect(a.confidence).toBe("proven");
      expect(a.basis).toContain("virtual_cards.provider");
    });

    it("never defaults a card row to the issuer we happen to use", () => {
      const a = attributeRail({ type: "card_funding", cardProvider: null });
      expect(a.rail).toBe("Unknown");
      expect(a.confidence).toBe("unknown");
      expect(a.basis).toMatch(/virtual_cards\.provider is empty/);
    });

    it("distinguishes 'the column is empty' from 'no card row was matched'", () => {
      const empty = attributeRail({ type: "card_funding", cardProvider: null });
      const unmatched = attributeRail({ type: "card_funding" });
      expect(empty.basis).not.toEqual(unmatched.basis);
      expect(unmatched.basis).toMatch(/no card row was matched/);
    });

    it("attributes a card row to the CARD's issuer, never to the bank rail", () => {
      for (const type of ["card_funding", "card_withdrawal", "card_creation_fee"]) {
        expect(attributeRail({ type, cardProvider: "swerv" }).rail, type).toBe("Swerv");
      }
    });
  });

  describe("inbound funding — the provider is stored on the virtual account", () => {
    it("reads it from virtual_accounts.provider and calls it proven", () => {
      const a = attributeRail({ type: "deposit", fundingAccountProvider: "psb" });
      expect(a.rail).toBe("9PSB");
      expect(a.confidence).toBe("proven");
    });

    it('treats the "legacy" backfill default as Unknown, not as 9PSB', () => {
      const a = attributeRail({ type: "deposit", fundingAccountProvider: "legacy" });
      expect(a.rail).toBe("Unknown");
      expect(a.confidence).toBe("unknown");
      expect(a.basis).toMatch(/legacy/);
    });
  });

  describe("movements that never touch a provider", () => {
    it("names internal movements so nobody hunts for a reference that never existed", () => {
      const a = attributeRail({ type: "refund", hasTransferLeg: false });
      expect(a.rail).toBe("PulsePay internal");
      expect(a.basis).toMatch(/no provider reference should be expected/);
    });

    it("does NOT call it internal when there is a transfer leg", () => {
      expect(attributeRail({ type: "refund", hasTransferLeg: true }).rail).toBe("9PSB");
    });
  });

  describe("outbound bank transfers", () => {
    it("says 9PSB but only as DECLARED, because bank_transfers stores no provider", () => {
      const a = attributeRail({ type: "transfer", hasTransferLeg: true });
      expect(a.rail).toBe("9PSB");
      expect(a.confidence).toBe("declared");
      expect(a.basis).toMatch(/no provider column/);
    });
  });

  it("answers Unknown for a type it has no rule for, and says so", () => {
    const a = attributeRail({ type: "something_new" });
    expect(a.rail).toBe("Unknown");
    expect(a.basis).toMatch(/no attribution rule/);
  });

  it("survives a blank or missing type without inventing a provider", () => {
    for (const type of [null, undefined, ""]) {
      expect(attributeRail({ type }).rail).toBe("Unknown");
    }
  });
});

describe("what a reference's shape establishes", () => {
  it("recognises legacy, historical, permanent-namespaced and provider-prefixed 9PSB bill references", () => {
    for (const ref of [
      "9PA000000000000123",
      "9PAR80000000000123",
      "PPY-9PAR80000000000123",
      "9PAN7Q4K2X90000000000001",
      "PPY-9PAN7Q4K2X90000000000001",
    ]) {
      const o = describeReference(ref);
      expect(o.rail, ref).toBe("9PSB");
      expect(o.confidence, ref).toBe("proven");
    }
  });

  it("will not accept a short 9P… as one of ours", () => {
    expect(describeReference("9PA123").rail).toBe("Unknown");
  });

  it("recognises a VTpass request id", () => {
    const o = describeReference("202609111230VTA1234567890");
    expect(o.rail).toBe("VTpass");
    expect(o.confidence).toBe("proven");
  });

  it("recognises internal reversal references as involving no provider", () => {
    for (const ref of ["REFUND-4211", "XFER-REFUND-88", "VAULT-AF-12-2026-09"]) {
      expect(describeReference(ref).rail, ref).toBe("PulsePay internal");
    }
  });

  it("treats an issuer-shaped ref_ as an INDICATION, never as proof", () => {
    const o = describeReference("ref_hdiVHC7gZAXNBBrWVihF");
    expect(o.rail).toBe("Swerv");
    expect(o.confidence).toBe("declared");
    expect(o.basis).toMatch(/does not control this format/);
  });

  it("does not treat a bare PP prefix as a signal", () => {
    expect(describeReference("PP7QK3M2XA9V").rail).toBe("Unknown");
    expect(describeReference("PP0234").rail).toBe("Unknown");
    expect(describeReference("PP-AIR00042").rail).toBe("Unknown");
  });

  it("reports PP-XFER- as PulsePay's own reference on a declared rail", () => {
    const o = describeReference("PP-XFER-9912");
    expect(o.rail).toBe("9PSB");
    expect(o.confidence).toBe("declared");
    expect(o.basis).toMatch(/identifies the transfer/);
  });

  it("keeps the all-digit NIP-session rule weak and says it is weak", () => {
    const o = describeReference("100004250911123456789");
    expect(o.confidence).toBe("declared");
    expect(o.basis).toMatch(/weak evidence/);
  });

  it("says nothing at all about an empty or unrecognised reference", () => {
    expect(describeReference(null).rail).toBe("Unknown");
    expect(describeReference("   ").confidence).toBe("unknown");
    expect(describeReference("whatever-this-is").rail).toBe("Unknown");
  });
});

describe("flagging a row whose reference points somewhere else", () => {
  it("stays silent when the row and the reference agree", () => {
    const row = attributeRail({ type: "card_funding", cardProvider: "swerv" });
    expect(attributionConflict(row, describeReference("ref_abc123def456"))).toBeNull();
  });

  it("speaks when a bank-rail row carries an issuer-shaped reference", () => {
    const row = attributeRail({ type: "transfer", hasTransferLeg: true });
    const conflict = attributionConflict(row, describeReference("ref_abc123def456"));
    expect(conflict).toContain("9PSB");
    expect(conflict).toContain("Swerv");
    expect(conflict).toMatch(/before acting on it/);
  });

  it("does not manufacture a conflict out of two unknowns", () => {
    const row = attributeRail({ type: "card_funding", cardProvider: null });
    expect(attributionConflict(row, describeReference("mystery"))).toBeNull();
  });

  it("does not flag an internal reference on a provider row", () => {
    const row = attributeRail({ type: "transfer", hasTransferLeg: true });
    expect(attributionConflict(row, describeReference("REFUND-77"))).toBeNull();
  });

  it("flags two DECLARED answers that disagree", () => {
    const row = attributeRail({ type: "transfer", hasTransferLeg: true });
    const ref = describeReference("ref_zzz999888777");
    expect(row.confidence).toBe("declared");
    expect(ref.confidence).toBe("declared");
    expect(attributionConflict(row, ref)).not.toBeNull();
  });
});
