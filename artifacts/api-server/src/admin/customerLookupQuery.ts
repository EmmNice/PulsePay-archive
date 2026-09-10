/**
 * Pure query-classification for the admin customer lookup.
 *
 * Split out from `customerLookup.ts` so it carries NO database import and can be unit
 * tested on its own. It decides which identifier families a raw operator query could
 * belong to; the DB-touching search in `customerLookup.ts` acts on the result.
 */

import { normaliseTicketReference } from "../support/reference.js";

/** A UUID, e.g. a wallet transaction reference. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What a search row tells the operator about why it matched. */
export type MatchReason =
  | "customer_id"
  | "account_number"
  | "phone"
  | "email"
  | "name"
  | "transaction_reference"
  | "case_reference";

/**
 * Which identifier families a raw query could be. A query can match several families at
 * once (an all-digit string is both a candidate account number and part of a phone), and
 * every matching family is searched — the operator does not have to say which kind of
 * thing they pasted, and no family searches by card PAN.
 */
export interface QueryPlan {
  trimmed: string;
  /** Digits only, for account/phone matching. */
  digits: string;
  isEmail: boolean;
  /** Exactly ten digits — a candidate NUBAN account number. */
  isAccountNumber: boolean;
  /** Enough digits to be worth matching against a stored phone number. */
  isPhone: boolean;
  /** A normalised case reference (PP-XXXXXX) if it is one. */
  caseReference: string | null;
  /** A UUID — a candidate wallet transaction reference or user id. */
  isUuid: boolean;
  /** Free text worth matching against name/email, and a provider reference. */
  isFreeText: boolean;
}

export function classifyQuery(raw: string): QueryPlan {
  const trimmed = (raw ?? "").trim();
  const digits = trimmed.replace(/\D/g, "");
  const isEmail = /.+@.+\..+/.test(trimmed);
  const caseReference = normaliseTicketReference(trimmed);
  return {
    trimmed,
    digits,
    isEmail,
    isAccountNumber: digits.length === 10,
    // 11 (0803…), 13 (234803…) or 14 (+234…) NG forms all reduce to >=10 digits; we
    // match a stored phone by its trailing digits, so anything >=10 is worth a look.
    isPhone: digits.length >= 10,
    caseReference,
    isUuid: UUID_RE.test(trimmed),
    // Letters present and at least two characters — a name or a provider reference.
    isFreeText: /[a-z]/i.test(trimmed) && trimmed.length >= 2,
  };
}
