/**
 * Public identifiers.
 *
 * Every externally-visible id is opaque, prefixed and random. Internal bigint
 * primary keys never appear in an API response, a URL or a webhook payload.
 *
 * WHY NOT EXPOSE THE PRIMARY KEY
 *
 *   A sequential id tells anyone holding one roughly how many exist and lets
 *   them ask for the neighbours. Combined with a missing authorisation check
 *   that is a straightforward enumeration attack, and the whole point of the
 *   row-level-security work is to stop a single missing check becoming a
 *   breach — so the ids should not invite the attempt in the first place.
 *
 * WHY A PREFIX
 *
 *   `pay_` versus `txn_` versus `pyt_` makes a mis-wired integration obvious at
 *   a glance, in a log line, and in a support conversation. Passing a payout id
 *   where a payment id was expected fails with something readable instead of a
 *   confusing not-found.
 */
import { randomBytes } from "node:crypto";

/**
 * Prefixes, one per externally-addressable resource.
 *
 * Kept as a closed map rather than free-form strings so a typo is a compile
 * error and so the full set is greppable in one place.
 */
export const ID_PREFIXES = {
  business: "bus",
  businessUser: "usr",
  businessInvite: "inv",
  director: "dir",
  document: "doc",
  apiKey: "key",
  providerAccount: "pac",
  virtualAccount: "vac",
  customer: "cus",
  payment: "pay",
  transaction: "txn",
  paymentAttempt: "pat",
  paymentLink: "lnk",
  refund: "ref",
  payout: "pyt",
  dispute: "dsp",
  settlement: "stl",
  ledgerAccount: "lac",
  ledgerTransaction: "ltx",
  webhookEndpoint: "whe",
  webhookEvent: "evt",
  feeRule: "fee",
  complianceEvent: "cmp",
  unattributedInflow: "uni",
  reconciliationRun: "rcn",
  discrepancy: "dsc",
} as const;

export type ResourceKind = keyof typeof ID_PREFIXES;

/**
 * Crockford-style base32, without the characters that get misread.
 *
 * No I, L, O or U: the first three are confusable with 1 and 0, and excluding U
 * avoids accidentally spelling unfortunate words in a customer-visible id.
 */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** 24 characters of base32 is ~120 bits: far beyond any collision concern. */
const RANDOM_LENGTH = 24;

function randomToken(length: number): string {
  // Rejection sampling rather than `byte % 32`.
  //
  // 256 is divisible by 32, so modulo happens to be uniform here — but relying
  // on that silently breaks the moment the alphabet length changes, and a subtly
  // biased identifier generator is not something anyone would notice in review.
  const limit = 256 - (256 % ALPHABET.length);
  let out = "";
  while (out.length < length) {
    const bytes = randomBytes(length);
    for (const byte of bytes) {
      if (byte >= limit) continue;
      out += ALPHABET[byte % ALPHABET.length];
      if (out.length === length) break;
    }
  }
  return out;
}

/** Generate a public id, e.g. `pay_3F7K9QW2XJ8ND4TR6VBHZ1MC`. */
export function newPublicId(kind: ResourceKind): string {
  return `${ID_PREFIXES[kind]}_${randomToken(RANDOM_LENGTH)}`;
}

/** Check that an id has the prefix the caller expects. */
export function isPublicId(value: unknown, kind: ResourceKind): boolean {
  if (typeof value !== "string") return false;
  const prefix = `${ID_PREFIXES[kind]}_`;
  if (!value.startsWith(prefix)) return false;
  const token = value.slice(prefix.length);
  return token.length === RANDOM_LENGTH && [...token].every((c) => ALPHABET.includes(c));
}

/**
 * Which kind of resource an id refers to, or null.
 *
 * Lets a handler reject a well-formed id of the wrong type with a precise
 * message rather than a bare 404 that sends the integrator looking in the wrong
 * place.
 */
export function resourceKindOf(value: string): ResourceKind | null {
  const separator = value.indexOf("_");
  if (separator <= 0) return null;
  const prefix = value.slice(0, separator);
  const entry = Object.entries(ID_PREFIXES).find(([, p]) => p === prefix);
  return entry ? (entry[0] as ResourceKind) : null;
}

/**
 * A merchant-facing API key secret.
 *
 * The environment is in the plaintext prefix so a key pasted into the wrong
 * deployment is identifiable before it is used — and so a leaked string in a log
 * or a screenshot is immediately recognisable as a credential rather than
 * looking like an opaque id.
 *
 * Only the hash is ever stored. This value is shown once and is not recoverable.
 */
export function newApiKeySecret(
  environment: "sandbox" | "production",
  keyType: "secret" | "public",
): string {
  const kind = keyType === "secret" ? "sk" : "pk";
  const env = environment === "production" ? "live" : "test";
  return `pp_${kind}_${env}_${randomToken(32)}`;
}

/** The last four characters, for display next to a key the merchant cannot re-read. */
export function last4(secret: string): string {
  return secret.slice(-4);
}
