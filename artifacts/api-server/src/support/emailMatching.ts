/**
 * Pure text rules for matching an inbound email to a support case.
 *
 * Separate from `inboundEmail.ts` because these are string functions with no
 * database and no provider behind them, and the rules they encode are the whole
 * correctness argument for threading. Keeping them here means they can be tested
 * directly, without a database connection standing between the test and the rule.
 */

import { normaliseTicketReference } from "./reference";

/**
 * Find a PP-XXXXXX reference anywhere in a string.
 *
 * The `PP-` prefix is REQUIRED. Matching bare six-digit numbers would be a
 * disaster in this domain: support email about money is full of them — amounts
 * ("debited 102394"), dates ("120826"), card fragments and phone numbers — and any
 * of those would silently attach a new complaint to an unrelated stranger's case.
 */
export function findTicketReference(text: string): string | null {
  const match = String(text ?? "").match(/\bPP-\d{4,10}\b/i);
  if (!match) return null;
  return normaliseTicketReference(match[0]);
}

/**
 * Strip a leading Re:/Fwd: chain so an emailed case gets a readable subject.
 *
 * Anchored and repeated rather than global: a subject of "Refund request" must keep
 * its "Re" — stripping any occurrence would turn it into "fund request".
 */
export function cleanSubject(subject: string): string {
  return String(subject ?? "")
    .replace(/^(\s*(re|fw|fwd|aw|antwort)\s*:\s*)+/i, "")
    .trim();
}
