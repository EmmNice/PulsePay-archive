export type FloatEvidenceVerdict = "AUTHORITATIVE_BALANCE" | "BLOCKED";

export interface ProviderFloatEvidence {
  provider: string;
  verdict: FloatEvidenceVerdict;
  accountCode: string;
  endpoint: string | null;
  reason: string;
  endpointsChecked?: readonly string[];
}

export const PROVIDER_FLOAT_EVIDENCE: Readonly<Record<string, ProviderFloatEvidence>> = {
  psb: {
    provider: "psb",
    verdict: "BLOCKED",
    accountCode: "cash:psb:float",
    endpoint: null,
    reason:
      "9PSB exposes no pooled-float balance. `wallet_enquiry` (per NUBAN) and `get_wallet` (per BVN) " +
      "return CUSTOMER balances, not our operating position, and `wallet_transactions` is a per-NUBAN " +
      "statement. An aggregate we assemble from those is our own arithmetic, so it cannot serve as an " +
      "external anchor. The opening position stays BLOCKED until 9PSB supplies a statement or balance " +
      "for the pooled account, or Finance supplies attested provider evidence for it.",
    endpointsChecked: [
      "GET /api/v1/wallet_enquiry — per-NUBAN customer balance, used for name resolution",
      "POST /api/v1/get_wallet — per-BVN customer wallet",
      "POST /api/v1/wallet_transactions — per-NUBAN statement, used by inbound/fundingReconciler",
      "POST /api/v1/get_request_status, /api/v1/wallet_requery — per-transaction status, not a balance",
    ],
  },

  swerv: {
    provider: "swerv",
    verdict: "BLOCKED",
    accountCode: "cash:swerv:float",
    endpoint: null,
    reason:
      "The card issuer reports per-CARD balances (`GET /cards/{id}`) but exposes no corporate float " +
      "or account balance for the funds backing them. Totalling the cards would measure customer " +
      "positions, not ours. The opening position stays BLOCKED pending attested provider evidence.",
    endpointsChecked: [
      "GET /cards/{id} — per-card balance via card_provider_adapter.getCard",
      "no documented corporate balance, statement or float endpoint",
    ],
  },

  flutterwave: {
    provider: "flutterwave",
    verdict: "BLOCKED",
    accountCode: "cash:in_transit:flutterwave",
    endpoint: null,
    reason:
      "Used for collections rather than as a pre-funded float, and no balance endpoint is integrated. " +
      "Any position would be derived from settlements we expect rather than a figure Flutterwave " +
      "reports, so it is not an anchor.",
    endpointsChecked: ["no balance or settlement-position endpoint integrated"],
  },
} as const;

export function floatEvidenceFor(provider: string): ProviderFloatEvidence | null {
  return PROVIDER_FLOAT_EVIDENCE[String(provider ?? "").trim().toLowerCase()] ?? null;
}

export function floatEvidenceReport() {
  const providers = Object.values(PROVIDER_FLOAT_EVIDENCE);
  return {
    reconcilable: providers.filter((p) => p.verdict === "AUTHORITATIVE_BALANCE").map((p) => p.provider),
    blocked: providers.filter((p) => p.verdict === "BLOCKED").map((p) => p.provider),
    providers,
    note:
      "A float is reconcilable only where the provider reports the balance itself. The BLOCKED floats " +
      "are not estimated, and their opening positions are not derived from movement or from " +
      "per-customer aggregates — they stay BLOCKED until the provider supplies a figure or Finance " +
      "supplies attested evidence.",
  };
}
