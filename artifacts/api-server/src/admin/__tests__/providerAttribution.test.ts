/**
 * Naming the provider that holds a movement — and refusing to guess one.
 *
 * ## The report
 *
 * > "My card ticket, I try to pass it to support and try to check in admin for providers, I am
 * > seeing 9PSB. The backend should recognize, or rather admin should know, if this id is 9PSB or
 * > Swerv or our bill provider, to avoid doing money mistake."
 *
 * The mechanism is not what it looks like. **Nothing labelled a card row 9PSB.** Nothing labelled
 * it at all: the trace screen printed "Provider reference" with a bare value beside it, and the only
 * provider-NAME field in the console reads `transactions.bill_provider`, which is NULL for anything
 * that is not a bill. The frame around that unlabelled value is a page whose tab reads "9PSB
 * Integration" and whose neighbouring panel prints "9PSB reference" on every row — so an operator
 * reading a card issuer's `ref_…` concluded 9PSB, and the screen invited it.
 *
 * ## What these tests are really protecting
 *
 * Not that the answers are right — that a WRONG answer is never presented as a right one. The
 * failure this replaces was a confident-looking screen with invisible provenance, and the easiest
 * way to recreate it is to make `Unknown` default to whichever provider is most common. `schema.ts`
 * records that exact incident on `virtual_accounts`: with no provider column, `?? "9PSB"` "stamped
 * the approved provider's name onto a record the approved provider never opened".
 *
 * So the assertions below are mostly about restraint: what must NOT be claimed, and which answers
 * must stay weak even though a stronger one would read better.
 */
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
      // The DB stores "vtpass"; operators, dashboards and the provider all write "VTpass".
      expect(attributeRail({ type: "data", billProvider: "vtpass" }).rail).toBe("VTpass");
    });

    it("refuses to guess a bill's provider when the column is empty", () => {
      /*
       * The single most important assertion in this file. Bills route to 9PSB or VTpass by a
       * catalogue mapping an operator can change at runtime, so a guess here sends someone to the
       * wrong dashboard to chase a vend that is sitting in the other one.
       */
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
      /*
       * THE regression guard for the reported defect, pointing the other way. Defaulting an
       * unlabelled card row to "Swerv" would be the same mistake as `?? "9PSB"` — a plausible
       * answer with nothing behind it, on the screen where someone decides whether to refund.
       */
      const a = attributeRail({ type: "card_funding", cardProvider: null });
      expect(a.rail).toBe("Unknown");
      expect(a.confidence).toBe("unknown");
      expect(a.basis).toMatch(/virtual_cards\.provider is empty/);
    });

    it("distinguishes 'the column is empty' from 'no card row was matched'", () => {
      /*
       * `null` means looked up and blank — a data gap worth fixing. `undefined` means the lookup did
       * not happen or matched nothing. Both are Unknown, and an operator needs to know which,
       * because only one of them means "go and populate that column".
       */
      const empty = attributeRail({ type: "card_funding", cardProvider: null });
      const unmatched = attributeRail({ type: "card_funding" });
      expect(empty.basis).not.toEqual(unmatched.basis);
      expect(unmatched.basis).toMatch(/no card row was matched/);
    });

    it("attributes a card row to the CARD's issuer, never to the bank rail", () => {
      // The reported confusion, asserted directly: a card movement is not a 9PSB movement.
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
      /*
       * `virtual_accounts.provider` is `NOT NULL DEFAULT 'legacy'` for rows written before the
       * column existed. "legacy" is not a provider. Mapping it to 9PSB would recreate, in a new
       * place, the precise incident that caused the column to be added.
       */
      const a = attributeRail({ type: "deposit", fundingAccountProvider: "legacy" });
      expect(a.rail).toBe("Unknown");
      expect(a.confidence).toBe("unknown");
      expect(a.basis).toMatch(/legacy/);
    });
  });

  describe("movements that never touch a provider", () => {
    it("names internal movements so nobody hunts for a reference that never existed", () => {
      /*
       * Worth as much as naming the providers. An operator looking for a missing provider reference
       * on an internal refund is searching for something that was never supposed to exist, and
       * "Unknown" would keep them looking.
       */
      const a = attributeRail({ type: "refund", hasTransferLeg: false });
      expect(a.rail).toBe("PulsePay internal");
      expect(a.basis).toMatch(/no provider reference should be expected/);
    });

    it("does NOT call it internal when there is a transfer leg", () => {
      // A refund that went out over the bank rail is not an internal movement.
      expect(attributeRail({ type: "refund", hasTransferLeg: true }).rail).toBe("9PSB");
    });
  });

  describe("outbound bank transfers", () => {
    it("says 9PSB but only as DECLARED, because bank_transfers stores no provider", () => {
      /*
       * The distinction this whole module exists for. Nothing on a `bank_transfers` row says which
       * rail carried it — there is only `gateway_reference` — so this answer comes from how the
       * build routes transfers. That is useful and it is not evidence, and it stops being true the
       * day a second rail is added, with nothing in the data marking the old rows.
       */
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
  it("recognises a 9PSB bill reference by its exact 18-character format", () => {
    const o = describeReference("9PA000000000000123");
    expect(o.rail).toBe("9PSB");
    expect(o.confidence).toBe("proven");
  });

  it("will not accept a short 9P… as one of ours", () => {
    /*
     * `psb-bills.ts` zero-pads to a fixed 18 characters, so a shorter `9P…` was not minted here.
     * Claiming it would be reading a coincidence as provenance.
     */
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
    /*
     * This is the reference from the actual report — `ref_hdiVHC7gZAXNBBrWVihF`. Recognising it is
     * the useful half; refusing to call it proof is the honest half. PulsePay does not control that
     * format and no contract fixes it, so the basis says to confirm against the card's own provider.
     */
    const o = describeReference("ref_hdiVHC7gZAXNBBrWVihF");
    expect(o.rail).toBe("Swerv");
    expect(o.confidence).toBe("declared");
    expect(o.basis).toMatch(/does not control this format/);
  });

  it("does not treat a bare PP prefix as a signal", () => {
    /*
     * `PP` prefixes transfer public references, staff ids (`PP0234`) and support ticket ids. "Starts
     * with PP" is three unrelated things, so it must establish nothing.
     */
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
    /*
     * The check that would have caught the reported confusion at source. This is not necessarily an
     * error — but it IS the moment to stop and read rather than press a refund button, which is the
     * entire ask.
     */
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
    /*
     * A refund credit legitimately carries `REFUND-<id>` while sitting on a rail that originally
     * involved a provider. Flagging it would be noise, and noise on a warning is how the warning
     * gets ignored on the day it matters.
     */
    const row = attributeRail({ type: "transfer", hasTransferLeg: true });
    expect(attributionConflict(row, describeReference("REFUND-77"))).toBeNull();
  });

  it("flags two DECLARED answers that disagree", () => {
    // Two weak signals pointing different ways is precisely when a human should look.
    const row = attributeRail({ type: "transfer", hasTransferLeg: true });
    const ref = describeReference("ref_zzz999888777");
    expect(row.confidence).toBe("declared");
    expect(ref.confidence).toBe("declared");
    expect(attributionConflict(row, ref)).not.toBeNull();
  });
});
