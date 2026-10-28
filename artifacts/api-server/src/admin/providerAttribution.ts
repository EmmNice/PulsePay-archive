export type RailName = "9PSB" | "Swerv" | "VTpass" | "Flutterwave" | "PulsePay internal" | "Unknown";

export type RailConfidence = "proven" | "declared" | "unknown";

export interface RailAttribution {
  rail: RailName;
  basis: string;
  confidence: RailConfidence;
}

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

const CARD_LEDGER_TYPES = new Set(["card_funding", "card_withdrawal", "card_creation_fee"]);

const BILL_LEDGER_TYPES = new Set(["airtime", "data", "electricity", "cable"]);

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

function nameFor(stored: string | null | undefined): RailName | null {
  const key = String(stored ?? "").trim().toLowerCase();
  if (key === "" || key === "legacy" || key === "unknown") return null;
  return STORED_PROVIDER_NAMES[key] ?? null;
}

export interface AttributionInput {
  type: string | null | undefined;
  billProvider?: string | null;
  cardProvider?: string | null;
  fundingAccountProvider?: string | null;
  hasTransferLeg?: boolean;
}

export function attributeRail(input: AttributionInput): RailAttribution {
  const type = String(input.type ?? "").trim().toLowerCase();

  if (BILL_LEDGER_TYPES.has(type)) {
    const stored = nameFor(input.billProvider);
    if (stored) {
      return {
        rail: stored,
        confidence: "proven",
        basis: `transactions.bill_provider records "${input.billProvider}" on this row`,
      };
    }
    return {
      rail: "Unknown",
      confidence: "unknown",
      basis:
        "this is a bill, but transactions.bill_provider is empty — bills route to either 9PSB or " +
        "VTpass by catalogue mapping, so the rail cannot be established from this row",
    };
  }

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

  if (INTERNAL_LEDGER_TYPES.has(type) && !input.hasTransferLeg) {
    return {
      rail: "PulsePay internal",
      confidence: "declared",
      basis:
        `a "${type}" moves value between PulsePay's own records and has no transfer leg, so no ` +
        "provider is involved and no provider reference should be expected",
    };
  }

  if (type === "transfer" || type === "withdrawal" || input.hasTransferLeg) {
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

export interface ReferenceOrigin {
  rail: RailName;
  basis: string;
  confidence: RailConfidence;
}

export function describeReference(reference: string | null | undefined): ReferenceOrigin {
  const ref = String(reference ?? "").trim();
  if (ref === "") {
    return { rail: "Unknown", basis: "no reference recorded", confidence: "unknown" };
  }

  if (/^(?:PPY-)?9P[ADEC](?:\d{15}|[A-Z][A-Z0-9]\d{13}|[A-Z][A-Z0-9]{7}\d{13})$/.test(ref.toUpperCase())) {
    return {
      rail: "9PSB",
      confidence: "proven",
      basis: "a legacy, historical R8, or permanent-namespaced 9PSB bill reference",
    };
  }

  if (/^\d{12}VT[ADEC]\d+$/.test(ref.toUpperCase())) {
    return {
      rail: "VTpass",
      confidence: "proven",
      basis: "a <timestamp>VT<kind><id> request id, the format the retired VTpass integration minted",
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

export function attributionConflict(
  row: RailAttribution,
  ref: ReferenceOrigin,
): string | null {
  if (row.confidence === "unknown" || ref.confidence === "unknown") return null;
  if (row.rail === ref.rail) return null;
  if (ref.rail === "PulsePay internal" || row.rail === "PulsePay internal") return null;
  return (
    `This transaction is attributed to ${row.rail} (${row.confidence}), but its reference looks ` +
    `like ${ref.rail} (${ref.confidence}). Confirm which system holds this movement before acting on it.`
  );
}
