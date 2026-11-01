import { storage } from "./storage.js";
import { PROVIDER_FLOAT_EVIDENCE } from "./vas/providerFloatEvidence.js";

export const BILL_PROVIDER_COST_TYPE = "bill_provider_cost";

export interface ProviderCostFacts {
  provider: string;
  kind: string;
  transactionId: number;
  faceValue: number;
  commission: number;
  totalCharged: number;
  customerPaid: number;
  rate?: string | null;
}

export function realMargin(facts: Pick<ProviderCostFacts, "customerPaid" | "totalCharged">): number {
  return Number((facts.customerPaid - facts.totalCharged).toFixed(2));
}

export async function recordProviderCost(facts: ProviderCostFacts): Promise<void> {
  const margin = realMargin(facts);
  try {
    if (margin < 0) {
      console.error(
        `[BillCost] NEGATIVE MARGIN on ${facts.kind} tx ${facts.transactionId} via ${facts.provider}: ` +
          `customer paid ₦${facts.customerPaid.toFixed(2)}, ${facts.provider} charged ` +
          `₦${facts.totalCharged.toFixed(2)} (face ₦${facts.faceValue.toFixed(2)}, ` +
          `commission ₦${facts.commission.toFixed(2)}${facts.rate ? `, rate ${facts.rate}` : ""}) ` +
          `→ margin ₦${margin.toFixed(2)}. Review this product's routing or its negotiated rate.`,
      );
    }
    await storage.recordRevenue(
      BILL_PROVIDER_COST_TYPE,
      margin,
      String(facts.transactionId),
      `${facts.kind} via ${facts.provider}: face ₦${facts.faceValue.toFixed(2)}, ` +
        `charged ₦${facts.totalCharged.toFixed(2)}, commission ₦${facts.commission.toFixed(2)}` +
        `${facts.rate ? ` @ ${facts.rate}` : ""}`,
      { wholesaleCost: facts.totalCharged, netMargin: margin },
    );
    await journalVasMargin(facts, margin);
  } catch (err: any) {
    console.error(
      `[BillCost] could not record provider cost for tx ${facts.transactionId}: ${String(err?.message ?? err)}`,
    );
  }
}

async function journalVasMargin(facts: ProviderCostFacts, margin: number): Promise<void> {
  // Only a prepaid provider that reports our balance draws margin out of asset:vas_prepaid.
  // None is in the chain today, so this posts nothing until one is.
  if (PROVIDER_FLOAT_EVIDENCE[facts.provider]?.verdict !== "AUTHORITATIVE_BALANCE") return;
  if (!Number.isFinite(margin) || margin === 0) return;

  const { postPlatformPair } = await import("./ledgerPost.js");
  const minor = Math.round(Math.abs(margin) * 100);
  if (minor <= 0) return;

  await postPlatformPair(
    margin > 0
      ? {
          ref: `vas:margin:${facts.transactionId}`,
          kind: "vas_margin",
          debitCode: "asset:vas_prepaid",
          creditCode: "income:fees",
          amountMinor: minor,
          sourceTable: "platform_revenue",
          sourceId: String(facts.transactionId),
          metadata: { provider: facts.provider, kind: facts.kind, wholesale: facts.totalCharged },
        }
      : {
          ref: `vas:loss:${facts.transactionId}`,
          kind: "vas_negative_margin",
          debitCode: "expense:provider_fees",
          creditCode: "asset:vas_prepaid",
          amountMinor: minor,
          sourceTable: "platform_revenue",
          sourceId: String(facts.transactionId),
          metadata: { provider: facts.provider, kind: facts.kind, wholesale: facts.totalCharged },
        },
  );
}
