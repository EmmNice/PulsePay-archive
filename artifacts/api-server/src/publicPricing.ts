import { db } from "./db";
import { getControl, getControlBool, getControlNumber } from "./controls";
import { getPricingTiers, loadP2PPricing, MINIMUM_TRANSFER_NGN } from "./pricing";
import * as cardFees from "./cards/fees";

/**
 * The customer-facing fee schedule, read from the same controls the charging code reads.
 *
 * Public on purpose: the marketing site shows these figures so fees are visible before sign-up.
 * Nothing here is per-customer. Wholesale cost, margin and free-transfer tokens are left out,
 * because they are either internal or depend on who is asking. The charging paths remain the
 * authority; this is a read of their inputs, never a second copy of their rules.
 */
export interface PublicFeeSchedule {
  currency: "NGN";
  bankTransfer: {
    minimumAmount: number;
    /** Fee per bracket. When every bracket charges the same, `flatFee` is that figure. */
    brackets: Array<{ label: string; minAmount: number; maxAmount: number | null; fee: number }>;
    flatFee: number | null;
  };
  pulsepayTransfer:
    | { mode: "free" }
    | { mode: "allowance"; freePerDay: number; feeAfterAllowance: number; reset: "lagos_day" | "rolling_24h" };
  deposit: { fee: number; type: "none" | "flat" | "percentage"; percentage: number | null; cap: number | null };
  bills: { convenienceFeeEnabled: boolean };
  cards: {
    usd: { issuanceUsd: number; maintenanceUsd: number; maintenanceEveryDays: number };
    ngn: { issuanceNgn: number; maintenance: 0 };
  };
  updatedAt: string;
}

export async function publicFeeSchedule(): Promise<PublicFeeSchedule> {
  const [tiers, flatFallback, p2p, inboundEnabled, inboundType, inboundFlat, inboundPct, inboundCap, vasFee, card] =
    await Promise.all([
      getPricingTiers(),
      getControlNumber("outbound_fee_flat_rate"),
      loadP2PPricing(),
      getControlBool("inbound_fee_enabled"),
      getControl("inbound_fee_type"),
      getControlNumber("inbound_flat_rate"),
      getControlNumber("inbound_percentage_rate"),
      getControlNumber("inbound_cap"),
      getControlBool("vas_convenience_fee_enabled"),
      cardFees.cardPricing(db),
    ]);

  const brackets = tiers.length
    ? tiers.map((t) => ({ label: t.label, minAmount: t.minAmount, maxAmount: t.maxAmount, fee: t.standardFee }))
    : [{ label: "Any amount", minAmount: 0, maxAmount: null, fee: flatFallback }];
  const fees = new Set(brackets.map((b) => b.fee));

  const percentage = inboundType === "percentage";
  return {
    currency: "NGN",
    bankTransfer: {
      minimumAmount: MINIMUM_TRANSFER_NGN,
      brackets,
      flatFee: fees.size === 1 ? brackets[0]!.fee : null,
    },
    pulsepayTransfer:
      p2p.mode === "free"
        ? { mode: "free" }
        : { mode: "allowance", freePerDay: p2p.freePerDay, feeAfterAllowance: p2p.feeAfterAllowance, reset: p2p.reset },
    deposit: inboundEnabled
      ? {
          fee: percentage ? 0 : inboundFlat,
          type: percentage ? "percentage" : "flat",
          percentage: percentage ? inboundPct : null,
          cap: inboundCap > 0 ? inboundCap : null,
        }
      : { fee: 0, type: "none", percentage: null, cap: null },
    bills: { convenienceFeeEnabled: vasFee },
    cards: {
      usd: {
        issuanceUsd: card.issuanceUsd,
        maintenanceUsd: card.maintenanceUsd,
        maintenanceEveryDays: cardFees.MAINTENANCE_CYCLE_DAYS,
      },
      ngn: { issuanceNgn: card.issuanceNgn, maintenance: 0 },
    },
    updatedAt: new Date().toISOString(),
  };
}
