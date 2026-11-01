/**
 * Nigerian geography, shared by the API server and both clients.
 *
 * State and LGA values end up on 9PSB KYC submissions, so the server must be able to
 * reject values that are not real; that is why the list is a package, not a component.
 */
/*
 * Keep this specifier extensionless. Metro does not map `.js` onto `.ts`, so `./lga-data.js`
 * typechecks and builds for web but fails the mobile bundle. `moduleResolution: "bundler"`
 * makes extensionless correct for tsc.
 */
import { NIGERIA_LGAS } from "./lga-data";

export { NIGERIA_LGAS };

/** All 36 states plus FCT, alphabetically. */
export const NIGERIA_STATES: readonly string[] = Object.keys(NIGERIA_LGAS);

/** Total LGA count, asserted by the tests. Nigeria has 774. */
export const NIGERIA_LGA_COUNT = Object.values(NIGERIA_LGAS).reduce((n, l) => n + l.length, 0);

/** True when the string is exactly one of the 37 state labels. */
export function isNigerianState(value: unknown): value is string {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(NIGERIA_LGAS, value);
}

/**
 * The LGAs of a state, or an empty array for an unknown state.
 *
 * Returns empty rather than throwing, since callers usually populate a dependent dropdown.
 */
export function lgasForState(state: string | null | undefined): readonly string[] {
  if (!state) return [];
  return NIGERIA_LGAS[state] ?? [];
}

/**
 * True when `lga` belongs to `state`.
 *
 * Clients can send a mismatched pair (pick Lagos, choose Ikeja, then switch to Kano). Some LGA
 * names exist in two states (Surulere, Ekiti, Obi), so the LGA cannot be validated on its own.
 */
export function isLgaOfState(state: unknown, lga: unknown): boolean {
  if (!isNigerianState(state) || typeof lga !== "string") return false;
  return NIGERIA_LGAS[state].includes(lga);
}

/**
 * Compose the single-line address 9PSB's `open_wallet` expects.
 *
 * The provider takes one `address` string and `provisionPsbWallet` reads `users.address`
 * directly. This is the only place the structured columns are flattened.
 */
export function formatNigerianAddress(parts: {
  street?: string | null;
  lga?: string | null;
  city?: string | null;
  state?: string | null;
}): string {
  return [parts.street, parts.city, parts.lga, parts.state]
    .map((p) => (p ?? "").trim())
    .filter(Boolean)
    .join(", ");
}


/* Mobile numbers. Shared because the web app, mobile app and server all need them. */
export {
  KNOWN_PREFIXES,
  NETWORK_IDS,
  detectNetwork,
  isCompleteNigerianMsisdn,
  localPrefix,
  networkLabel,
  normaliseNetworkName,
  type NetworkId,
} from "./phone";

/*
 * Broadband providers (Smile and Spectranet). Kept separate from `NETWORK_IDS`: a broadband
 * customer types an account number, not a mobile line, so prefix detection must never produce
 * one. See `BROADBAND_PROVIDER_IDS`.
 */
export {
  BROADBAND_PROVIDER_IDS,
  broadbandAccountLabel,
  broadbandProviderLabel,
  isPlausibleBroadbandAccount,
  normaliseBroadbandProvider,
  type BroadbandProviderId,
} from "./phone";


/*
 * Electricity distribution companies, shared so web and mobile send the same provider ids.
 * See `./discos`. Extensionless for Metro, as with `./lga-data`.
 */
export {
  DISCOS,
  DISCO_IDS,
  DISCO_ID_TUPLE,
  discoById,
  isKnownDisco,
  type Disco,
} from "./discos";



/*
 * Bank display identity: the short tag and brand colour behind a bank tile, shared so both apps
 * label a bank the same way. The key is the bank name, not the code, because the bank list comes
 * from 9PSB; see `./banks`. Extensionless for Metro, as with `./lga-data`.
 */
export {
  BANK_BRANDS,
  BANK_DOMAINS,
  PULSEPAY_BANK_BRAND,
  UNKNOWN_BANK_COLOURS,
  bankBrandByCode,
  bankBrandByName,
  bankDomain,
  bankShortLabel,
  bankTile,
  normaliseBankName,
  type BankBrand,
  type BankTile,
} from "./banks";


/*
 * Regulatory constants the server enforces and both clients explain, such as the CBN
 * device-change ceiling. Extensionless for Metro, as with `./lga-data`.
 */
export {
  CBN_REACTIVATION_DAILY_LIMIT,
  CBN_REACTIVATION_DAILY_LIMIT_LABEL,
  CBN_REACTIVATION_HOURS,
} from "./regulation";
