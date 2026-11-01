/*
 * A card as staff may see it in the admin console. This is the only place an admin card is shaped,
 * and it removes the secret columns of `virtual_cards` by their real names (PCI).
 */

/** Columns that must never leave the server in an admin response. */
export const CARD_SECRET_COLUMNS = ["fullCardNumber", "fullCardNumberEncrypted", "cardCvv", "cardPinHash"] as const;

/** Who issues the card, in words. 9PSB is PulsePay's wallet bank and never issues cards. */
export function cardIssuerLabel(provider: string | null | undefined): string {
  const p = String(provider ?? "").trim().toLowerCase();
  if (!p) return "Swerv";
  if (p === "swerv") return "Swerv";
  return p.charAt(0).toUpperCase() + p.slice(1);
}

export function maskCardNumber(value: string | null | undefined): string {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length < 4) return "•••• ••••";
  return `•••• ${digits.slice(-4)}`;
}

export function adminCardView<T extends Record<string, unknown>>(card: T | null | undefined): Record<string, unknown> | null {
  if (!card) return null;
  const safe: Record<string, unknown> = { ...card };
  for (const k of CARD_SECRET_COLUMNS) delete safe[k];
  // Any other spelling a future column might use.
  for (const k of Object.keys(safe)) {
    if (/^(cvv|cvc|pin|pan|fullpan|track\d?|trackdata)$/i.test(k)) delete safe[k];
  }
  safe.hasCardPin = Boolean((card as Record<string, unknown>).cardPinHash);
  safe.maskedNumber = maskCardNumber(String((card as Record<string, unknown>).maskedNumber ?? ""));
  safe.issuer = cardIssuerLabel((card as Record<string, unknown>).provider as string | null);
  return safe;
}
