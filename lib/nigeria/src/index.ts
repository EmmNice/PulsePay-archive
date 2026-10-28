/**
 * Nigerian geography, shared by the API server and both clients.
 *
 * ## Why this is a package and not a constant in a page
 *
 * The only state list in the codebase was a 37-entry `NG_STATES` array declared
 * as a local `const` inside `pulsepay-web/src/pages/KYC.tsx` — not exported, so
 * the server could not validate against it and the mobile app could not render
 * it. There were no LGAs at all.
 *
 * A state or LGA the customer picks ends up on a KYC submission to 9PSB, so the
 * server has to be able to reject a value that is not real. That means the list
 * cannot live in a component.
 */
/*
 * Extensionless, deliberately — do not "fix" this back to `./lga-data.js`.
 *
 * Metro, which bundles the React Native app, does not map a `.js` specifier onto a
 * `.ts` file. Vite and tsc both do, so a `.js` specifier here typechecks, builds the web
 * app, passes every test, and then fails only when the MOBILE app imports this package:
 *
 *     Unable to resolve module ./lga-data.js from lib/nigeria/src/index.ts
 *
 * Which is exactly what happened. This package had been web- and server-only, so the
 * specifier was harmless until the airtime screen imported it for the network-prefix
 * table — and the failure surfaced as an EAS build erroring in the "Bundle JavaScript"
 * phase, a long way from the line that caused it.
 *
 * `moduleResolution: "bundler"` in tsconfig.base.json makes extensionless correct for
 * tsc, and it resolves in all three bundlers.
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
 * Empty rather than throwing: the caller is usually populating a dependent
 * dropdown, where "no options yet" is the correct rendering for "no state chosen
 * yet" and an exception would be a crash on first paint.
 */
export function lgasForState(state: string | null | undefined): readonly string[] {
  if (!state) return [];
  return NIGERIA_LGAS[state] ?? [];
}

/**
 * True when `lga` genuinely belongs to `state`.
 *
 * This is the check the server needs. A client can send any pair it likes, and
 * an LGA that exists but belongs to a different state is exactly what a
 * half-finished dependent dropdown produces — the user picks Lagos, chooses
 * Ikeja, then changes the state to Kano and submits Ikeja.
 *
 * Note that three LGA names legitimately appear in two states each (Surulere in
 * Lagos and Oyo; Ekiti in Ekiti and Kwara; Obi in Benue and Nasarawa), so
 * validating the LGA on its own would accept a mismatched pair.
 */
export function isLgaOfState(state: unknown, lga: unknown): boolean {
  if (!isNigerianState(state) || typeof lga !== "string") return false;
  return NIGERIA_LGAS[state].includes(lga);
}

/**
 * Compose the single-line address 9PSB's `open_wallet` expects.
 *
 * The provider takes one `address` string, and `provisionPsbWallet` reads
 * `users.address` directly. Structured columns are what the customer fills in and
 * what we can validate; this is the one place they are flattened, so the
 * flattening is consistent rather than reimplemented per caller.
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


/*
 * Mobile numbers.
 *
 * Same reason the state/LGA data lives here: it is Nigeria-specific reference data
 * that the web app, the mobile app and the server all need, and the alternative is
 * the copy-per-page arrangement this replaced (two duplicated prefix tables on web,
 * none at all on mobile).
 */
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
 * Broadband providers — Smile and Spectranet.
 *
 * Exported from `./phone` but a separate concept from `NETWORK_IDS`, and the separation is the
 * point: a broadband customer types an account number, not a mobile line, so nothing that detects a
 * network from a prefix can ever produce one of these. See the block comment on
 * `BROADBAND_PROVIDER_IDS` for why folding them into `NetworkId` would have re-created the bug that
 * left broadband unreachable.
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
 * Electricity distribution companies.
 *
 * Same reason as the phone prefixes above: the list was duplicated per app and had
 * drifted until web and mobile shared NO id at all, which meant every web electricity
 * payment sent a provider product key that could not exist. See `./discos`.
 *
 * Extensionless for Metro, as with `./lga-data` — do not add `.js`.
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
 * Bank display identity — the short tag and brand colour behind a bank tile.
 *
 * Shared for the same reason as the DISCO list, caught one step earlier. The tag was being
 * derived TWICE and differently: `pulsepay-mobile/lib/transferLogic.ts` had a tested regex
 * table producing "GTB", while `pulsepay-web/src/pages/Transfer.tsx` did an inline
 * `.replace(" Bank","").replace(" MFB","").replace(" Limited","")` producing "Guaranty Trust".
 * The same bank, labelled two different ways in the two apps, in the same transfer flow.
 *
 * Unlike `./discos`, the authoritative key here is the NAME rather than the provider code —
 * `./banks` explains why at length, and the short version is that the bank list is 9PSB's, not
 * ours, so a hardcoded NIP table would be unverifiable constants.
 *
 * Extensionless for Metro, as with `./lga-data` — do not add `.js`.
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
 * Regulatory constants the server enforces and both clients explain.
 *
 * Same reason as everything above: the CBN device-change ceiling was one constant on the
 * server and three hand-typed copies on the clients, which is the copy-per-page arrangement
 * this package exists to replace.
 *
 * Extensionless for Metro, as with `./lga-data` — do not add `.js`.
 */
export {
  CBN_REACTIVATION_DAILY_LIMIT,
  CBN_REACTIVATION_DAILY_LIMIT_LABEL,
  CBN_REACTIVATION_HOURS,
} from "./regulation";
