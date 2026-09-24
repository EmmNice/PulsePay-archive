import { normaliseTicketReference } from "../support/reference.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type MatchReason =
  | "customer_id"
  | "account_number"
  | "phone"
  | "email"
  | "name"
  | "transaction_reference"
  | "case_reference";

export interface QueryPlan {
  trimmed: string;
  digits: string;
  isEmail: boolean;
  isAccountNumber: boolean;
  isPhone: boolean;
  caseReference: string | null;
  isUuid: boolean;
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
    isPhone: digits.length >= 10,
    caseReference,
    isUuid: UUID_RE.test(trimmed),
    isFreeText: /[a-z]/i.test(trimmed) && trimmed.length >= 2,
  };
}
