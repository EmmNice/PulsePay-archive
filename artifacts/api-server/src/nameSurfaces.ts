// Every place a customer's name appears, and what happens to each one when the name changes.
//
// ## Why this is a registry and not a list in someone's head
//
// A name change was approved and the name changed in some places and not others. Nobody could say
// which places, because "everywhere" was never written down — it was whatever
// `applyNameChangeNow` happened to touch, plus two `console.error` lines for the surfaces it knew
// it had skipped.
//
// So this enumerates them. Each surface says which class it belongs to, and the class decides what
// an approval does to it. `nameSurfaceCoverage.test.ts` scans the schema for every name-bearing
// column and fails if one is not listed here — so a new table with a customer name in it cannot be
// added without somebody deciding what a rename should do to it.
//
// ## The four classes, and why a rename does not simply update everything
//
// OURS — PulsePay owns the value. A rename writes it. `users` is the only one.
//
// PROVIDER — the value belongs to 9PSB or the card issuer and we hold a copy. A rename writes what
// the PROVIDER now holds, never what we wish they held. This matters more than it looks: the name on
// a NUBAN is returned by 9PSB to any bank doing a name enquiry, so if we showed our new name while
// 9PSB still had the old one, everyone sending money to that account would see a different name from
// the one in our app. Showing theirs is the honest choice, and the reason approval is gated on the
// provider having renamed first.
//
// EMBOSSED — set once at the provider and not changeable. The card face is printed at issue and
// Swerv has no rename endpoint; only a reissue changes it. A rename reports this rather than fixing
// it, because pretending otherwise would have the app disagree with the plastic in the customer's
// hand.
//
// HISTORICAL — a record of what was true at the time, and rewriting it would be falsifying a
// record. A receipt from March should say the name that was on the account in March. These are
// deliberately left alone, and that is not the same thing as being forgotten.

/** What kind of thing a name surface is, which decides what a rename does to it. */
export type NameSurfaceClass = "ours" | "provider" | "embossed" | "historical";

export interface NameSurface {
  /** `table.column`, matching the database exactly, because the coverage test reads the schema. */
  id: string;
  class: NameSurfaceClass;
  /** What a customer or an admin would call this, for the approval report. */
  label: string;
  /** Why it behaves this way. Shown to the admin for anything a rename does not update. */
  reason: string;
  /** What has to happen for this to carry the new name, when an approval cannot do it. */
  remedy?: string;
}

export const NAME_SURFACES: readonly NameSurface[] = Object.freeze([
  {
    id: "users.first_name",
    class: "ours",
    label: "Name across the app",
    reason: "PulsePay owns this. It is what the app, receipts and notifications read.",
  },
  {
    id: "users.last_name",
    class: "ours",
    label: "Surname across the app",
    reason:
      "PulsePay owns this. Paired with the first name everywhere a full name is shown, so the two are written in the same statement or neither is.",
  },
  {
    id: "users.middle_name",
    class: "ours",
    label: "Middle name",
    reason: "PulsePay owns this. Optional, and cleared rather than kept when a rename drops it.",
  },
  {
    id: "users.pending_first_name",
    class: "ours",
    label: "Scheduled name change",
    reason:
      "A self-service rename waits an hour before taking effect, and this holds it until then. Cleared by the same write that applies the name, so it cannot linger and be applied twice.",
  },
  {
    id: "users.pending_middle_name",
    class: "ours",
    label: "Scheduled name change",
    reason: "The armed middle name, cleared when the change is applied.",
  },
  {
    id: "users.pending_last_name",
    class: "ours",
    label: "Scheduled name change",
    reason: "The armed surname, cleared when the change is applied.",
  },
  {
    id: "admin_name_change_requests.requested_full_name",
    class: "historical",
    label: "The name-change request itself",
    reason:
      "What the customer asked to be called, as they asked it. Rewriting a request to match its own outcome would destroy the only record of what was requested and by whom.",
  },
  {
    id: "admin_name_change_requests.previous_full_name",
    class: "historical",
    label: "The name the request replaced",
    reason:
      "The name on the account before the change. It exists precisely so the previous name is still recoverable, so a rename must never touch it.",
  },
  {
    id: "business_verifications.contact_person_first_name",
    class: "historical",
    label: "Business verification submission",
    reason:
      "The contact person as submitted for KYB review, which is evidence of what was sent to the verifier at the time.",
    remedy: "Submit a fresh business verification if the contact person's name must change on file.",
  },
  {
    id: "business_verifications.contact_person_last_name",
    class: "historical",
    label: "Business verification submission",
    reason: "The contact person's surname as submitted for KYB review.",
    remedy: "Submit a fresh business verification if it must change on file.",
  },
  {
    id: "virtual_accounts.account_name",
    class: "provider",
    label: "Wallet account name",
    reason:
      "9PSB owns the name on the NUBAN and returns it to any bank doing a name enquiry. We mirror what they hold so the app cannot disagree with what a sender sees.",
    remedy:
      "9PSB must amend the account first. Send the customer's ID and a signed authorisation letter, then approve — or use the wallet-name refresh once they confirm.",
  },
  {
    id: "virtual_accounts.all_accounts",
    class: "provider",
    label: "Wallet account name (provider record)",
    reason: "The stored copy of every account 9PSB returned for this customer.",
    remedy: "Mirrored together with the account name above.",
  },
  {
    id: "qr_merchants.account_name",
    class: "provider",
    label: "QR settlement account name",
    reason:
      "The name on the wallet that QR settlements land in. It follows the wallet, because it is the same account.",
    remedy: "Mirrored together with the wallet account name.",
  },
  {
    id: "qr_merchants.name",
    class: "historical",
    label: "QR merchant registration",
    reason:
      "What 9PSB recorded when the merchant was registered. Kept as-is so a mismatch with the customer's current name stays visible rather than being quietly overwritten.",
    remedy: "Re-register the merchant with 9PSB if the registered name must change.",
  },
  {
    id: "virtual_cards.name_on_card",
    class: "embossed",
    label: "Name on the USD card",
    reason:
      "Printed on the card at issue. The card provider has no rename endpoint, so the existing card keeps the name it was made with.",
    remedy: "Reissue the card. The new one carries the current name.",
  },
  {
    id: "bank_transfers.recipient_account_name",
    class: "historical",
    label: "Past transfer recipients",
    reason:
      "The name the receiving bank returned at the time of each transfer. A receipt has to keep saying what it said.",
  },
  {
    id: "saved_beneficiaries.account_name",
    class: "provider",
    label: "Beneficiary lists of customers who pay this one",
    reason:
      "A cached name enquiry, not a record of the past: it is there so a payer can recognise who they are paying. Once 9PSB hold the new name, every stored copy is a name the bank no longer returns, which reads to the payer as the wrong account.",
    remedy:
      "Rewritten from the confirmed wallet name as part of the approval. If it did not run, each payer's copy corrects the next time they send to this account.",
  },
  {
    id: "statement_verifications.account_name",
    class: "historical",
    label: "Issued statement verification",
    reason:
      "What a statement said when it was issued, served to whoever scans the QR code on it — a landlord, an embassy, a lender. Each download mints a new reference holding the name at that moment, so rewriting old rows would make a document disagree with its own verification and read as forged.",
  },
  {
    id: "disputes.first_name",
    class: "historical",
    label: "Dispute records",
    reason: "The name on file when the dispute was raised. Evidence, not a display field.",
  },
  {
    id: "disputes.last_name",
    class: "historical",
    label: "Dispute records",
    reason: "The name on file when the dispute was raised.",
  },
  {
    id: "chat_messages.sender_name",
    class: "historical",
    label: "Support conversation history",
    reason: "What was displayed when each message was sent.",
  },
  {
    id: "inbound_credit_quarantine.sender_name",
    class: "historical",
    label: "Quarantined inbound credits",
    reason:
      "The name of whoever SENT money in. Nothing to do with this customer's own name, and never touched by a rename.",
  },
] as const);

/** Surfaces an approval is expected to write. Anything else is reported, not changed. */
export const UPDATED_ON_RENAME: readonly NameSurfaceClass[] = Object.freeze(["ours", "provider"]);

export function nameSurface(id: string): NameSurface | undefined {
  return NAME_SURFACES.find((s) => s.id === id);
}

export function surfacesOfClass(cls: NameSurfaceClass): readonly NameSurface[] {
  return NAME_SURFACES.filter((s) => s.class === cls);
}

/** The outcome for one surface, after an approval has run. */
export interface NameSurfaceOutcome {
  id: string;
  label: string;
  class: NameSurfaceClass;
  /** True when this surface now carries the new name. */
  carriesNewName: boolean;
  /** Why not, and what to do about it. Present only when `carriesNewName` is false. */
  reason?: string;
  remedy?: string;
}

/**
 * Turn the raw results of an approval into a report an admin can act on.
 *
 * The whole point is that the answer is never "done": a rename lands on some surfaces immediately,
 * waits on a provider for others, and needs a card reissue for one. An approval that reported only
 * success is what let a half-applied rename look finished.
 */
export function describeNameSurfaces(applied: {
  /** True once `users` has been written. */
  users: boolean;
  /**
   * True when the wallet name was mirrored from what the provider now holds. Null when the customer
   * has no wallet, so there is no wallet name to be stale.
   */
  walletMirrored: boolean | null;
  /** True when the QR settlement name was mirrored. Absent when the customer has no QR merchant. */
  qrMirrored?: boolean | null;
  /**
   * How many other customers' saved beneficiary rows were rewritten. Null when nobody has this
   * customer saved. Zero is a success: every copy already carried the new name. `false` is a failure,
   * which zero must never be mistaken for.
   */
  beneficiariesMirrored?: number | false | null;
  /** True when the customer holds at least one card that keeps its embossed name. */
  hasCard?: boolean;
}): NameSurfaceOutcome[] {
  const out: NameSurfaceOutcome[] = [];

  for (const surface of NAME_SURFACES) {
    // Historical surfaces are not part of a rename at all, and listing them as failures would bury
    // the two that actually need action.
    if (surface.class === "historical") continue;

    let carries: boolean;
    if (surface.class === "ours") carries = applied.users;
    else if (surface.id === "virtual_cards.name_on_card") carries = false;
    else if (surface.id === "qr_merchants.account_name") {
      // Null means the customer has no QR merchant, so there is nothing to report either way.
      if (applied.qrMirrored === null || applied.qrMirrored === undefined) continue;
      carries = applied.qrMirrored;
    } else if (surface.id === "saved_beneficiaries.account_name") {
      // Null means nobody has this customer saved. A count means the rewrite ran — including zero,
      // which means every copy already carried the new name. `false` means it failed, and must not be
      // confused with zero.
      if (applied.beneficiariesMirrored === null || applied.beneficiariesMirrored === undefined) continue;
      carries = applied.beneficiariesMirrored !== false;
    } else {
      // No wallet, so no wallet name and nothing to act on.
      if (applied.walletMirrored === null) continue;
      carries = applied.walletMirrored;
    }

    // A card the customer does not have is not an outstanding item.
    if (surface.id === "virtual_cards.name_on_card" && !applied.hasCard) continue;

    out.push({
      id: surface.id,
      label: surface.label,
      class: surface.class,
      carriesNewName: carries,
      ...(carries ? {} : { reason: surface.reason, ...(surface.remedy ? { remedy: surface.remedy } : {}) }),
    });
  }

  return out;
}

/** The short line an admin sees: what landed, and what is still outstanding. */
export function summariseNameSurfaces(outcomes: readonly NameSurfaceOutcome[]): string {
  const outstanding = outcomes.filter((o) => !o.carriesNewName);
  if (outstanding.length === 0) {
    return "The new name is now on every surface PulsePay controls.";
  }
  return `Applied, but ${outstanding.length} place${outstanding.length === 1 ? "" : "s"} still ${
    outstanding.length === 1 ? "shows" : "show"
  } the previous name: ${outstanding.map((o) => o.label).join(", ")}.`;
}
