import type { CardBillingAddress } from "../../types/dtos.js";

export type { CardBillingAddress };

export interface SwervAddressFields {
  address_street?: string;
  address_city?: string;
  address_state?: string;
  address_postal_code?: string;
  address_country?: string;
}

function present(value: string | undefined | null): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

export function readBillingAddress(
  raw: SwervAddressFields | null | undefined,
): CardBillingAddress | undefined {
  if (!raw) return undefined;

  const street = present(raw.address_street);
  const postalCode = present(raw.address_postal_code);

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

export function formatBillingAddress(address: CardBillingAddress): string {
  return [address.street, address.city, address.state, address.postalCode, address.country]
    .filter((part): part is string => Boolean(part && part.trim()))
    .join(", ");
}
