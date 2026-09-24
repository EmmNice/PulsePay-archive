import type { SwervCardChargeEventData } from "./types.js";

export function chargeCardId(data: SwervCardChargeEventData): string | undefined {
  const nested = typeof data.card?.id === "string" ? data.card.id.trim() : "";
  if (nested) return nested;
  const flat = typeof data.card_id === "string" ? data.card_id.trim() : "";
  return flat || undefined;
}

export function isBusinessWalletCharge(data: SwervCardChargeEventData): boolean {
  const source = String(data.funding_source ?? "").trim().toUpperCase();
  return source === "" || source === "BUSINESS_WALLET";
}
