import { isLgaOfState, isNigerianState, formatNigerianAddress } from "@workspace/nigeria";
import { isValidNigerianPostcode } from "@workspace/kyc-tier2";

export interface Tier2AddressPatch {
  streetAddress?: string;
  city?: string;
  state?: string;
  lga?: string;
  postalCode?: string;
  postalCodeSource?: string;
  address?: string;
}

const text = (value: unknown): string => String(value ?? "").trim();

export function buildTier2AddressPatch(input: {
  documents: unknown;
  postalCode?: unknown;
  existingAddress?: string | null;
}): Tier2AddressPatch {
  const docs = (input.documents ?? {}) as Record<string, unknown>;
  const patch: Tier2AddressPatch = {};

  const street = [text(docs.houseNumber), text(docs.streetName)].filter(Boolean).join(" ");
  if (street) patch.streetAddress = street;

  const city = text(docs.city);
  if (city) patch.city = city;

  const state = text(docs.state);
  if (isNigerianState(state)) {
    patch.state = state;
    const lga = text(docs.localGovernment);
    if (lga && isLgaOfState(state, lga)) patch.lga = lga;
  }

  const postalCode = text(input.postalCode);
  if (isValidNigerianPostcode(postalCode)) {
    patch.postalCode = postalCode;
    patch.postalCodeSource = "USER_ENTERED";
  }

  if (!text(input.existingAddress) && patch.state) {
    const composed = formatNigerianAddress({
      street: patch.streetAddress ?? "",
      city: patch.city ?? "",
      lga: patch.lga ?? "",
      state: patch.state,
    });
    if (composed) patch.address = composed;
  }

  return patch;
}
