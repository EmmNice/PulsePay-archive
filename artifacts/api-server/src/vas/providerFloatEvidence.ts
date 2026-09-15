/**
 * WHICH PROVIDERS CAN TELL US WHAT WE HOLD WITH THEM — and which cannot.
 * ═════════════════════════════════════════════════════════════════════════════════════
 *
 * A float account can only be reconciled against an EXTERNAL figure. If the provider will not tell us
 * our own balance, then every number we hold for that float is our own arithmetic, and checking our
 * arithmetic against itself proves nothing. That distinction decides whether an opening position may
 * be captured automatically, so it is recorded here as data rather than re-derived at each call site.
 *
 * ## Why this is a table and not an `if`
 *
 * The temptation with a missing balance endpoint is to substitute something adjacent: sum the
 * per-customer wallets, take the last webhook, total the transfers we believe we sent. Each of those
 * is a DERIVED figure wearing an authoritative one's clothes, and each would silently convert "we
 * cannot verify this float" into "this float verifies". Writing the verdict down per provider, with the
 * exact endpoint that justifies it, makes the substitution visible as a change to this file.
 *
 * ## The verdicts, and what each licenses
 *
 * · `AUTHORITATIVE_BALANCE` — the provider returns OUR float balance from a named endpoint. An opening
 *   position may be captured automatically from it, and the float can be reconciled continuously.
 * · `BLOCKED` — no such endpoint. The opening position must stay BLOCKED and the float stays
 *   un-reconciled, reported as un-evidenced. It is NOT to be estimated, back-derived from movement, or
 *   inferred from a per-customer aggregate.
 *
 * There is deliberately no third verdict for "close enough".
 */

/** Whether a provider exposes an authoritative figure for the float WE hold with it. */
export type FloatEvidenceVerdict = "AUTHORITATIVE_BALANCE" | "BLOCKED";

export interface ProviderFloatEvidence {
  /** The provider key as it is stored in `vas_provider_balance_snapshot.provider`. */
  provider: string;
  verdict: FloatEvidenceVerdict;
  /** The ledger account this provider's float lives in, so the verdict is traceable to a balance. */
  accountCode: string;
  /** The exact call that returns our balance. Null when the verdict is BLOCKED. */
  endpoint: string | null;
  /** Why the verdict is what it is — the sentence an auditor gets instead of a shrug. */
  reason: string;
  /**
   * What was actually checked before concluding BLOCKED, so the conclusion is falsifiable. A provider
   * shipping a balance endpoint later should be able to read this and see exactly what to change.
   */
  endpointsChecked?: readonly string[];
}

/**
 * Every provider float this system holds a position in, and whether it can be proven.
 *
 * One entry per float, including the BLOCKED ones. Omitting the blocked providers would make this look
 * like a list of reconcilable floats rather than a complete account of what we hold and cannot check.
 */
export const PROVIDER_FLOAT_EVIDENCE: Readonly<Record<string, ProviderFloatEvidence>> = {
  /*
   * The only reconcilable float in the system. VTpass is prepaid and answers two questions nobody else
   * here answers: what our balance is, and what each vend charged it.
   */
  vtpass: {
    provider: "vtpass",
    verdict: "AUTHORITATIVE_BALANCE",
    accountCode: "asset:vas_prepaid",
    endpoint: "GET /api/balance",
    reason:
      "VTpass is prepaid and reports OUR balance from GET /api/balance, and every vend reply carries " +
      "the wholesale figure it charged that balance. Both anchors are the provider's own, so the " +
      "opening position can be captured from the provider and the float reconciled continuously.",
  },

  /*
   * 9PSB. The pooled float is the account customer funding lands in, and there is no endpoint for it.
   *
   * `wallet_enquiry` and `get_wallet` both return a balance, which is exactly what makes this worth
   * spelling out: they are PER-CUSTOMER balances, keyed by NUBAN and BVN respectively. Summing them
   * would produce a figure for the customer wallets, not for the pooled operating float, and it would
   * be assembled by us from N calls rather than reported by 9PSB as one position. That is a derived
   * number, and using it as a reconciliation anchor would be the precise error this registry exists to
   * prevent.
   */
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

  /*
   * The card issuer. Per-card balances exist and are used; the corporate float behind them does not
   * appear in the API at all. `float_alert_threshold_usd` defaults to 0 precisely because there is no
   * figure to compare a threshold against.
   */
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

  /*
   * Flutterwave is a collections gateway here, not a float we pre-fund: money passes through it to the
   * bank. Listed so the table answers "every provider", and BLOCKED because settlement timing means
   * any balance would have to be inferred from our own expectations.
   */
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

/** The evidence entry for a provider, or null when the provider is not a known float. */
export function floatEvidenceFor(provider: string): ProviderFloatEvidence | null {
  return PROVIDER_FLOAT_EVIDENCE[String(provider ?? "").trim().toLowerCase()] ?? null;
}

/**
 * Whether an opening position may be captured from this provider's own reported balance.
 *
 * An unknown provider is refused, not defaulted. A float nobody has assessed is exactly the case where
 * an automatic capture would invent an anchor.
 */
export function mayCaptureOpeningPositionAutomatically(provider: string): {
  allowed: boolean;
  reason: string;
} {
  const entry = floatEvidenceFor(provider);
  if (!entry) {
    return {
      allowed: false,
      reason:
        `${provider} is not a recorded provider float, so nothing is known about whether it can ` +
        "report its own balance. Add it to PROVIDER_FLOAT_EVIDENCE with the endpoint that justifies " +
        "the verdict before any position is captured for it.",
    };
  }
  if (entry.verdict !== "AUTHORITATIVE_BALANCE") {
    return { allowed: false, reason: entry.reason };
  }
  return { allowed: true, reason: entry.reason };
}

/** The whole table, for the readiness matrix and the float diagnostics. */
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
