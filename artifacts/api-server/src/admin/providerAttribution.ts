/**
 * Which provider's systems hold this movement — named, or admitted as unknown.
 *
 * ## The report
 *
 * > "My card ticket, I try to pass it to support and try to check in admin for providers, I am
 * > seeing 9PSB. The backend should recognize, or rather admin should know, if this id is 9PSB or
 * > Swerv or our bill provider, to avoid doing money mistake."
 *
 * The mechanism is worth stating precisely, because the obvious reading — "something labels card
 * rows as 9PSB" — is wrong. **Nothing labelled them at all.** The trace screen renders a field
 * called "Provider reference" with no provider name beside it, for every kind of transaction. The
 * only field in the whole console that prints a provider NAME reads `transactions.bill_provider`,
 * which is NULL for everything that is not a bill, so it does not render on a card row.
 *
 * What surrounds that unlabelled reference is a screen whose tab is called "9PSB Integration",
 * whose neighbouring panel prints the words "9PSB reference" in front of every row, and whose
 * section copy says "checked against 9PSB's own ledger". So an operator reading
 * `ref_hdiVHC7gZAXNBBrWVihF` — a card-issuer reference — inside that page concluded 9PSB, and was
 * being invited to. The absence of a label is not neutral when the frame around it has one.
 *
 * ## Why attribution is computed rather than stored
 *
 * The tempting fix is a `transactions.provider` column. That was considered and rejected for this
 * change: the ledger is written from a dozen places (transfers, card funding and withdrawal, four
 * bill types, refunds, reversals, vault settlement, fees), and a column only some of them populate
 * is worse than no column — it reads as authoritative while being blank or stale for whole classes
 * of row. `virtual_accounts` already carries that scar: its post-mortem in `schema.ts` records that
 * with no provider column the only way to tell one provider's row from another's was to regex a
 * bank name, and that `?? "9PSB"` then "stamped the approved provider's name onto a record the
 * approved provider never opened".
 *
 * So this derives attribution from what is ALREADY stored, in one place, and — this is the part
 * that matters — reports how strong each answer is. An operator about to move money needs to know
 * the difference between "the database says Swerv" and "everything on this rail goes to 9PSB in
 * this build".
 *
 * ## The three confidences, and why "unknown" is a first-class answer
 *
 *   · `proven`    — read from a stored provider column on a row belonging to THIS transaction.
 *   · `declared`  — derived from the ledger type plus this build's routing. True today, and not
 *                   evidence: it changes the day a second provider is added for that rail, and
 *                   nothing in the data would mark the old rows.
 *   · `unknown`   — it could not be established. Rendered as "not established", never as a guess.
 *
 * `unknown` exists because the alternative is the defect. A default of "Swerv" for card rows would
 * be the same class of mistake as `?? "9PSB"`, just pointing the other way — and on the one screen
 * whose entire purpose is deciding whether to move money, a plausible wrong answer is worse than
 * no answer. An operator who is told "not established" goes and looks. One who is told "Swerv"
 * does not.
 *
 * Read-only and pure. No I/O: the caller does the reads and hands over what it found, the same
 * arrangement as `cards/fundingVerdict.ts`.
 */

/**
 * The providers this platform actually moves money through.
 *
 * A closed set, so a typo cannot invent a provider, and deliberately including the two
 * non-provider answers: `PulsePay internal` for movements that never leave this platform, and
 * `Unknown` for the ones that cannot be established.
 */
export type RailName = "9PSB" | "Swerv" | "VTpass" | "Flutterwave" | "PulsePay internal" | "Unknown";

export type RailConfidence = "proven" | "declared" | "unknown";

export interface RailAttribution {
  rail: RailName;
  /**
   * How this was established, in a sentence an operator can check for themselves.
   *
   * Not decoration. The whole failure being fixed is a confident-looking screen whose provenance
   * was invisible, so every answer here carries its own reason — including the ones that say the
   * answer is weak.
   */
  basis: string;
  confidence: RailConfidence;
}

/**
 * Stored `provider` values, as they appear in the database, mapped to the name people use.
 *
 * The DB stores lowercase slugs (`"psb"`, `"vtpass"`); operators, dashboards and the providers
 * themselves use `9PSB` and `VTpass`. Mapping in one place stops the console showing three
 * spellings of one company.
 *
 * `legacy` is `virtual_accounts.provider`'s default for rows that predate the column being added.
 * It is NOT a provider, and it must not be shown as one — it maps to Unknown.
 */
const STORED_PROVIDER_NAMES: Record<string, RailName> = {
  psb: "9PSB",
  "9psb": "9PSB",
  ninepsb: "9PSB",
  swerv: "Swerv",
  swervpay: "Swerv",
  vtpass: "VTpass",
  flutterwave: "Flutterwave",
  fw: "Flutterwave",
};

/** Ledger types whose provider is the CARD issuer, not the bank rail. */
const CARD_LEDGER_TYPES = new Set(["card_funding", "card_withdrawal", "card_creation_fee"]);

/** Ledger types that are bills. Their provider is stored on the row itself. */
const BILL_LEDGER_TYPES = new Set(["airtime", "data", "electricity", "cable"]);

/**
 * Ledger types that never touch a provider at all.
 *
 * These are movements between PulsePay's own records: a wallet-to-wallet transfer, a refund credit,
 * a reversal, a vault movement, a fee. Naming them explicitly matters as much as naming the
 * providers — an operator hunting for a missing provider reference on an internal refund is
 * looking for something that was never supposed to exist, and "PulsePay internal" ends that search
 * where "Unknown" would prolong it.
 */
const INTERNAL_LEDGER_TYPES = new Set([
  "internal_transfer",
  "wallet_transfer",
  "refund",
  "reversal",
  "vault_deposit",
  "vault_withdrawal",
  "vault_payout",
  "fee",
  "card_maintenance_fee",
  "referral_bonus",
  "cashback",
]);

/** Normalise a stored provider slug to a display name, or null when it proves nothing. */
function nameFor(stored: string | null | undefined): RailName | null {
  const key = String(stored ?? "").trim().toLowerCase();
  if (key === "" || key === "legacy" || key === "unknown") return null;
  return STORED_PROVIDER_NAMES[key] ?? null;
}

export interface AttributionInput {
  /** `transactions.type`. */
  type: string | null | undefined;
  /** `transactions.bill_provider` — a stored column, populated for bills only. */
  billProvider?: string | null;
  /**
   * `virtual_cards.provider` for the card this transaction belongs to.
   *
   * Stored, so it PROVES the issuer when present. `undefined` means "not looked up", `null` means
   * "looked up and the column is empty" — and those are different answers, because the second one
   * is a data gap worth telling the operator about rather than a step that was skipped.
   */
  cardProvider?: string | null;
  /** `virtual_accounts.provider` for an inbound funding. Stored and `NOT NULL`. */
  fundingAccountProvider?: string | null;
  /** Whether a `bank_transfers` row exists for this ledger id. */
  hasTransferLeg?: boolean;
}

/**
 * Attribute one ledger row to a rail.
 *
 * Ordered strongest evidence first, and every branch returns its own basis. The order is the
 * design: a stored column always beats an inference, so a future provider change shows up as a
 * different `proven` answer rather than being overridden by a `declared` rule that has gone stale.
 */
export function attributeRail(input: AttributionInput): RailAttribution {
  const type = String(input.type ?? "").trim().toLowerCase();

  // ── 1. Bills: the provider is stored on the transaction itself ──────────────────
  if (BILL_LEDGER_TYPES.has(type)) {
    const stored = nameFor(input.billProvider);
    if (stored) {
      return {
        rail: stored,
        confidence: "proven",
        basis: `transactions.bill_provider records "${input.billProvider}" on this row`,
      };
    }
    /*
     * A bill with no provider recorded. Emphatically not "probably 9PSB": bills route to either
     * 9PSB or VTpass depending on a catalogue mapping that an operator can change at runtime, so
     * this is the case where guessing would send someone to the wrong dashboard to chase a vend.
     */
    return {
      rail: "Unknown",
      confidence: "unknown",
      basis:
        "this is a bill, but transactions.bill_provider is empty — bills route to either 9PSB or " +
        "VTpass by catalogue mapping, so the rail cannot be established from this row",
    };
  }

  // ── 2. Card operations: the issuer is stored on the card ────────────────────────
  if (CARD_LEDGER_TYPES.has(type)) {
    const stored = nameFor(input.cardProvider);
    if (stored) {
      return {
        rail: stored,
        confidence: "proven",
        basis: `virtual_cards.provider records "${input.cardProvider}" for the card on this transaction`,
      };
    }
    if (input.cardProvider === null) {
      return {
        rail: "Unknown",
        confidence: "unknown",
        basis:
          "this is a card operation, but virtual_cards.provider is empty for the matched card — " +
          "the issuer is not recorded on it, so it cannot be established from stored data",
      };
    }
    return {
      rail: "Unknown",
      confidence: "unknown",
      basis:
        "this is a card operation and no card row was matched to it, so the issuer could not be read",
    };
  }

  // ── 3. Inbound funding: the provider is stored on the virtual account ──────────
  if (type === "deposit" || type === "funding" || type === "inbound_transfer") {
    const stored = nameFor(input.fundingAccountProvider);
    if (stored) {
      return {
        rail: stored,
        confidence: "proven",
        basis: `virtual_accounts.provider records "${input.fundingAccountProvider}" for the account credited`,
      };
    }
    return {
      rail: "Unknown",
      confidence: "unknown",
      basis:
        "money arrived from outside, but the receiving account's provider could not be read — " +
        "note that virtual_accounts.provider defaults to \"legacy\" on rows that predate the column",
    };
  }

  // ── 4. Movements that never leave PulsePay ─────────────────────────────────────
  if (INTERNAL_LEDGER_TYPES.has(type) && !input.hasTransferLeg) {
    return {
      rail: "PulsePay internal",
      confidence: "declared",
      basis:
        `a "${type}" moves value between PulsePay's own records and has no transfer leg, so no ` +
        "provider is involved and no provider reference should be expected",
    };
  }

  // ── 5. Outbound bank transfers ─────────────────────────────────────────────────
  if (type === "transfer" || type === "withdrawal" || input.hasTransferLeg) {
    /*
     * DECLARED, not proven, and the distinction is real: `bank_transfers` has no provider column —
     * only `gateway_reference` — so nothing on the row says which bank rail carried it. Every
     * outbound naira transfer in this build goes through the 9PSB adapter, which is why the answer
     * is useful, and it is exactly the kind of fact that stops being true without any data changing.
     *
     * Saying so is the point. An operator told "9PSB (from this build's routing)" knows to check
     * the adapter if the reference does not resolve; one told "9PSB" flatly does not.
     */
    return {
      rail: "9PSB",
      confidence: "declared",
      basis:
        "outbound naira transfers are dispatched through the 9PSB adapter in this build. " +
        "bank_transfers has no provider column, so this is the routing rather than a stored value",
    };
  }

  return {
    rail: "Unknown",
    confidence: "unknown",
    basis: `there is no attribution rule for a "${type || "(blank)"}" transaction`,
  };
}

/* ─────────────────────────────────────────────────────────────────────────────
 * What a reference's SHAPE proves on its own
 * ────────────────────────────────────────────────────────────────────────────*/

export interface ReferenceOrigin {
  /** The rail the shape establishes, or `Unknown` when the shape proves nothing. */
  rail: RailName;
  /** What was recognised, for the operator to check against. */
  basis: string;
  /**
   * `proven` only for formats PulsePay MINTS with an anchored, tested parser. A vendor's own
   * format is never proven — see the note below.
   */
  confidence: RailConfidence;
}

/**
 * Read a reference and say what its shape establishes.
 *
 * This is the "paste a reference and tell me whose it is" half of the report, and it is
 * deliberately narrower than it could be. Only two kinds of format are trustworthy:
 *
 *   1. **Formats PulsePay mints**, which have a generator and an anchored parser in this repo —
 *      `9P<kind><15 digits>` for a 9PSB bill (exactly 18 characters, `psb-bills.ts`),
 *      `<12 digits>VT<kind><id>` for a VTpass one (`vtpass.ts`, whose own docstring says it exists
 *      "to tell a VTpass row from a 9PSB or FW one"), `PP-XFER-<id>`, `REFUND-<id>`,
 *      `XFER-REFUND-<id>`, `VAULT-AF-…`.
 *   2. Nothing else.
 *
 * **A vendor's own format is never `proven`.** `ref_…` and `txn_…` are what the card issuer
 * currently mints, and recognising them is genuinely useful — but we do not control that format,
 * no contract fixes it, and another vendor could mint the same shape tomorrow. So it is reported
 * as `declared` with the reason attached. That distinction is the difference between this being an
 * investigation aid and it being the next `?? "9PSB"`.
 *
 * `PP` alone establishes NOTHING and must never be treated as a signal: it prefixes transfer
 * public references, staff ids (`PP0234`) and support ticket ids, so "starts with PP" is three
 * unrelated things.
 */
export function describeReference(reference: string | null | undefined): ReferenceOrigin {
  const ref = String(reference ?? "").trim();
  if (ref === "") {
    return { rail: "Unknown", basis: "no reference recorded", confidence: "unknown" };
  }

  /*
   * 9PSB bills: `9P` + one of A/D/E/C + a 15-digit zero-padded transaction id, exactly 18
   * characters. Length is part of the match because `psb-bills.ts` pads to a fixed width, so a
   * shorter `9P…` is not one of ours and must not be claimed as one.
   */
  if (/^9P[ADEC]\d{15}$/.test(ref.toUpperCase())) {
    return {
      rail: "9PSB",
      confidence: "proven",
      basis: "an 18-character 9P<kind><id> bill reference, the format psb-bills.ts mints",
    };
  }

  if (/^\d{12}VT[ADEC]\d+$/.test(ref.toUpperCase())) {
    return {
      rail: "VTpass",
      confidence: "proven",
      basis: "a <timestamp>VT<kind><id> request id, the format vtpass.ts mints",
    };
  }

  if (/^FW[ADEC]\d+$/.test(ref.toUpperCase())) {
    return {
      rail: "Flutterwave",
      confidence: "proven",
      basis: "a legacy FW<kind><id> bill reference",
    };
  }

  if (/^PP-XFER-\d+$/.test(ref.toUpperCase())) {
    return {
      rail: "9PSB",
      confidence: "declared",
      basis:
        "PP-XFER-<id> is PulsePay's own transfer reference, sent to the bank rail as the " +
        "disbursement reference and idempotency key. It identifies the transfer; the rail it was " +
        "sent on is this build's routing rather than part of the reference",
    };
  }

  if (/^(XFER-REFUND-|REFUND-|VAULT-AF-)/i.test(ref)) {
    return {
      rail: "PulsePay internal",
      confidence: "proven",
      basis: "an internal reversal or auto-fund reference minted by PulsePay — no provider leg",
    };
  }

  /*
   * Issuer-shaped. Useful and NOT proof — see the docblock. The basis says so in the sentence the
   * operator reads, not only in this comment.
   */
  if (/^(ref|txn)_[A-Za-z0-9]{6,}$/.test(ref)) {
    return {
      rail: "Swerv",
      confidence: "declared",
      basis:
        "ref_/txn_ is the shape the card issuer currently mints. PulsePay does not control this " +
        "format and no contract fixes it, so treat it as an indication and confirm against the " +
        "card's own provider",
    };
  }

  /*
   * A bare long digit string is what 9PSB use for an inbound NIP session id, which PulsePay stores
   * verbatim as the provider reference. Deliberately `declared` and deliberately narrow: plenty of
   * things are digits, so this is the weakest rule here and says as much.
   */
  if (/^\d{12,}$/.test(ref)) {
    return {
      rail: "9PSB",
      confidence: "declared",
      basis:
        "an all-digit reference of this length is the shape of a 9PSB NIP session id, which is " +
        "stored verbatim for inbound credits. Digits alone are weak evidence — confirm it",
    };
  }

  return {
    rail: "Unknown",
    confidence: "unknown",
    basis: "this reference matches no format PulsePay mints or recognises",
  };
}

/**
 * Reconcile the row's attribution with what its reference looks like, and flag a disagreement.
 *
 * This is the check that would have caught the reported confusion at source: a card row whose
 * reference is `ref_…` agrees, and a row attributed to 9PSB carrying an issuer-shaped reference
 * does not. A disagreement is not necessarily an error — but it IS the moment to stop and read
 * rather than press a refund button, which is the entire ask.
 *
 * Only reported when BOTH sides establish something. Two unknowns are not a conflict, and a
 * `declared`-versus-`declared` mismatch is reported too, because two weak signals pointing in
 * different directions is precisely when a human should look.
 */
export function attributionConflict(
  row: RailAttribution,
  ref: ReferenceOrigin,
): string | null {
  if (row.confidence === "unknown" || ref.confidence === "unknown") return null;
  if (row.rail === ref.rail) return null;
  /*
   * An internal reference on a row attributed to a provider is the one benign case worth
   * excluding: a refund credit legitimately carries `REFUND-<id>` while sitting on a rail that
   * originally involved a provider.
   */
  if (ref.rail === "PulsePay internal" || row.rail === "PulsePay internal") return null;
  return (
    `This transaction is attributed to ${row.rail} (${row.confidence}), but its reference looks ` +
    `like ${ref.rail} (${ref.confidence}). Confirm which system holds this movement before acting on it.`
  );
}
