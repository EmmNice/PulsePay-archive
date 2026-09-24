export const NGN_CARD_MOVEMENT_CONTROL = "ngn_card_money_movement_enabled" as const;

export const NGN_CARD_MOVEMENT_REFUSAL = {
  code: "NGN_CARD_MOVEMENT_DISABLED",
  message:
    "Naira card top-ups and withdrawals are paused while we complete a review. " +
    "Your card and your wallet balance are not affected.",
} as const;

export type NgnCardMovementRefusal = typeof NGN_CARD_MOVEMENT_REFUSAL;

export function ngnCardMovementRefusal(args: {
  currency: string | null | undefined;
  enabled: boolean;
}): NgnCardMovementRefusal | null {
  if (args.enabled) return null;
  if (!isContainedCurrency(args.currency)) return null;
  return NGN_CARD_MOVEMENT_REFUSAL;
}

export function isContainedCurrency(raw: string | null | undefined): boolean {
  const currency = String(raw ?? "").trim().toUpperCase();
  return currency !== "USD";
}

export const NGN_CARD_MOVEMENT_HTTP_STATUS = 503;
