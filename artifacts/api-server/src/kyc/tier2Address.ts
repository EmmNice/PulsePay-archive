/**
 * Keep the address the customer typed into Tier 2.
 *
 * ## The bug this exists to fix
 *
 * The Tier 2 wizard asks for a complete residential address — house number, street,
 * landmark, city, state, LGA — and then throws all of it away. `POST /api/kyc/nin`
 * forwarded it to 9PSB and persisted only the ID document, so nothing about where the
 * customer lives survived the request.
 *
 * The consequence was not abstract. `missingCardDetails` reads `street_address`, `city`,
 * `state` and `postal_code` off the user, and those columns are written by exactly one
 * screen: the onboarding profile step. So a customer who completed Tier 2 — who had just
 * typed their full address and photographed a utility bill proving it — opened Create Card
 * and was told PulsePay needed more detail on their profile, then sent to a different
 * screen to type the same address a second time. That is the "users wait long to create a
 * card" complaint, and its cause is a missing `db.update`, not a slow provider.
 *
 * ## Why a module rather than a few lines in the route
 *
 * Every rule here is a judgement that deserves to be tested directly: which fields are
 * trustworthy enough to persist, when a provider-validated pair may be written, and above
 * all when `users.address` may be touched. Inline in `routes.ts` those decisions are
 * reachable only through a route that first needs a mocked 9PSB.
 */
import { isLgaOfState, isNigerianState, formatNigerianAddress } from "@workspace/nigeria";
import { isValidNigerianPostcode } from "@workspace/kyc-tier2";

/** Only the columns this module is allowed to write. */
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

/**
 * Turn a Tier 2 submission into the set of user columns to write.
 *
 * Returns only keys it is confident about, so the caller can spread it into an existing
 * `.set({...})` without overwriting good data with blanks. A field the customer left empty
 * is absent from the patch rather than present as `""` — Tier 2 is a resubmittable flow,
 * and a second attempt with one field cleared must not erase what the first attempt got
 * right.
 */
export function buildTier2AddressPatch(input: {
  documents: unknown;
  postalCode?: unknown;
  /** The current `users.address`, which decides whether that column may be rewritten. */
  existingAddress?: string | null;
}): Tier2AddressPatch {
  const docs = (input.documents ?? {}) as Record<string, unknown>;
  const patch: Tier2AddressPatch = {};

  /*
   * Street: the two fields 9PSB keeps apart, joined the way an address is written.
   *
   * `street_address` is one column and the card issuer wants one line. The house number
   * leads, as it does on an envelope. If only one of the two is present that one is used —
   * "Adeola Odeku Street" with no number is still a better address than nothing, and the
   * card issuer does not validate it.
   */
  const street = [text(docs.houseNumber), text(docs.streetName)].filter(Boolean).join(" ");
  if (street) patch.streetAddress = street;

  const city = text(docs.city);
  if (city) patch.city = city;

  /*
   * State and LGA are written only when they are internally consistent.
   *
   * 9PSB validates the pair and rejects a mismatch, so anything that reached this point
   * has usually been checked — but "usually" is not a guarantee, and these two columns
   * feed the card issuer's KYC. `isLgaOfState` matters because several LGA names repeat
   * across states (Surulere is in both Lagos and Oyo), so a state/LGA pair can be
   * individually valid and jointly wrong.
   *
   * The state gate is a plain `if`, not `&&`, so a bad LGA does not also discard a good
   * state.
   */
  const state = text(docs.state);
  if (isNigerianState(state)) {
    patch.state = state;
    const lga = text(docs.localGovernment);
    if (lga && isLgaOfState(state, lga)) patch.lga = lga;
  }

  /*
   * Postcode — validated, and stamped with its provenance in the same breath.
   *
   * The two are assigned together and never separately: a value with no source, or a
   * source with no value, is exactly the ambiguity the column was added to remove. Invalid
   * input is dropped rather than stored, because a malformed postcode still satisfies
   * `missingCardDetails` and would send the customer to the card issuer to be refused
   * there instead — a worse place to discover it.
   */
  const postalCode = text(input.postalCode);
  if (isValidNigerianPostcode(postalCode)) {
    patch.postalCode = postalCode;
    patch.postalCodeSource = "USER_ENTERED";
  }

  /*
   * ── `users.address` is only ever FILLED IN, never overwritten ────────────────────
   *
   * This is the most dangerous line in the module and the reason the caller passes the
   * current value in.
   *
   * `users.address` is the single derived string 9PSB `open_wallet` receives, and
   * `checkProvisioningReadiness` refuses to provision a wallet without it. A customer at
   * Tier 2 already has a wallet, so their `address` is a string 9PSB has already accepted
   * — possibly after a manual correction. Recomposing it from this submission would
   * silently replace a value the bank agreed to with one it has never seen, for no benefit
   * to anyone: the card issuer reads the structured columns above, not this.
   *
   * So it is written in one case only — when it is empty, where anything is an improvement
   * and its absence would otherwise block wallet provisioning outright.
   */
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
