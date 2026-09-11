/**
 * The card's BILLING address — the issuer's, not the cardholder's.
 *
 * ## Why this exists
 *
 * A USD virtual card is used at foreign merchants, and those merchants run AVS
 * (Address Verification Service): the billing address typed into the checkout form
 * is compared against the address on file at the issuer. A mismatch is declined.
 *
 * Our card issuer returns a **US** billing address on the card object — observed on
 * `card_U8wCYK4WotDsTdgnNEGC`:
 *
 *   address_street "1603 Capitol Avenue", address_city "Cheyenne",
 *   address_state "Wyoming", address_postal_code "82001", address_country "US"
 *
 * That is emphatically NOT the customer's Nigerian address collected during KYC.
 * A customer who types their own address at a US checkout fails AVS and the payment
 * is declined — with nothing in PulsePay to tell them why, because these five fields
 * were declared in `types.ts` and read by nothing.
 *
 * ## It is ONE address for the whole programme, not one per card
 *
 * This module was originally written on the belief that each card is assigned its own
 * address. It is not. Captured responses across five cards, two currencies and two
 * different cardholders all carry the identical Cheyenne address — it belongs to the
 * card programme, not to a card or to a person.
 *
 * Two consequences, and both are the caller's problem rather than this module's:
 *
 *   1. It is returned on NAIRA cards too, which never meet an AVS check. A domestic
 *      card has no use for a Wyoming address, and presenting one as *its* registered
 *      address is worse than presenting nothing. The reveal route therefore gates on
 *      currency; this function does not, because its job is to read what the issuer
 *      said and a currency test buried in a parser is a rule nobody finds.
 *   2. Nothing here may be described to a customer as specific to their card. The copy
 *      in both clients says "the billing address we hold for your dollar cards", which
 *      is what is actually true.
 *
 * The postal code Swerv requires at KYC (`information.postal_code`) and the postal
 * code on the card are therefore different values with different purposes: the first
 * identifies the person, the second is what a merchant verifies. Neither substitutes
 * for the other.
 *
 * ## Why it is read live rather than stored
 *
 * `/reveal` already asks the issuer for the CVV on every request because the CVV is
 * not stored. The billing address rides along on that same response, so surfacing it
 * needs no column, no migration, and no backfill for cards issued before today — and
 * it cannot go stale if Swerv ever re-issues a card to a different address.
 *
 * ## Why a partial address is dropped
 *
 * All-or-nothing on the two fields AVS actually checks. Swerv returns `""` (not
 * `undefined`) for fields it has not set — the same card object carries
 * `card_number: ""` and `masked_pan: ""` — so "present" has to mean non-empty after
 * trimming, or every card would appear to have an address made of empty strings.
 *
 * If the street or the postal code is missing, the whole address is withheld. Showing
 * four fields of five invites the customer to invent the fifth, which fails AVS and
 * looks like our defect; showing nothing is honest and sends them to support. City,
 * state and country are passed through when present because a checkout form needs
 * them, but their absence does not suppress the address.
 */

import type { CardBillingAddress } from "../../types/dtos.js";

export type { CardBillingAddress };

/** The five address fields as they arrive from Swerv. */
export interface SwervAddressFields {
  address_street?: string;
  address_city?: string;
  address_state?: string;
  address_postal_code?: string;
  address_country?: string;
}

/** Trim, and treat an empty or whitespace-only string as absent. */
function present(value: string | undefined | null): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Extract the billing address from a Swerv card object.
 *
 * @returns the address, or `undefined` when the issuer has not supplied a usable
 *   one. Never a partial address — see the module doc.
 */
export function readBillingAddress(
  raw: SwervAddressFields | null | undefined,
): CardBillingAddress | undefined {
  if (!raw) return undefined;

  const street = present(raw.address_street);
  const postalCode = present(raw.address_postal_code);

  // The two fields AVS verifies. Without both, the address cannot be used to
  // complete a checkout, so it is not offered at all.
  if (!street || !postalCode) return undefined;

  const city = present(raw.address_city);
  const state = present(raw.address_state);
  const country = present(raw.address_country);

  return {
    street,
    postalCode,
    ...(city ? { city } : {}),
    ...(state ? { state } : {}),
    ...(country ? { country } : {}),
  };
}

/**
 * Render the address as a single line, for display and for copying.
 *
 * Order is street, city, state, postal code, country — the order a US address is
 * conventionally written, so it reads correctly to a customer transcribing it.
 */
export function formatBillingAddress(address: CardBillingAddress): string {
  return [address.street, address.city, address.state, address.postalCode, address.country]
    .filter((part): part is string => Boolean(part && part.trim()))
    .join(", ");
}
