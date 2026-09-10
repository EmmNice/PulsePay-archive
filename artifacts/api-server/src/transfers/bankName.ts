/**
 * What institution did the money go to?
 * ─────────────────────────────────────────────────────────────────────────────
 * ## The defect this exists to remove
 *
 * The external transfer route resolved the recipient's bank like this:
 *
 * ```ts
 * // Get bank name from bank code
 * const bankName = req.body.bankName || accountNumber;
 * ```
 *
 * The comment describes something the code never did. It did not derive anything from the bank
 * code; it took a display string from the CLIENT, and when the client did not send one it
 * substituted THE RECIPIENT'S ACCOUNT NUMBER.
 *
 * The mobile app does not send `bankName` — its `POST /api/transfers/external` body is
 * `{ bankCode, accountNumber, accountName, amount, narration }`. So for every transfer made from
 * the phone, the recipient's bank was recorded as their account number. The web app happens to
 * send it, which is why this survived: the bug was invisible on the surface most likely to be
 * tested and universal on the one customers actually use.
 *
 * `bank_transfers.recipient_bank_name` is NOT NULL and is read by five separate surfaces, so one
 * wrong value was presented five times over:
 *
 *   • the emailed receipt — "Recipient bank: 1100011303", directly above
 *     "Account number: ••••••1303", which is how it was finally reported
 *   • the in-app success receipt's `destination`
 *   • the PDF statement's counterparty label — "FATAI GANIU · 1100011303"
 *   • the assistant's counterparty label, same shape
 *   • `saved_beneficiaries.bank_name`, so the customer's own address book learned it
 *
 * ## Why the account number is a worse fallback than no answer
 *
 * Not merely unhelpful — actively misleading, and in the one direction that matters on a receipt.
 * A receipt is the document a customer forwards to prove where money went. An account number
 * sitting in the "bank" row invites the reader to treat it as an institution identifier, and it
 * appears beside the MASKED account number, so the same receipt discloses the full NUBAN in one
 * row while carefully hiding it in the next. The masking added to these templates was undone by
 * the field next to it.
 *
 * ## The rule
 *
 * The bank code is authoritative and the client's string is a hint. `bankCode` is already
 * validated on the transfer path and already resolved against the provider's own list to populate
 * the customer's bank dropdown, so the name can be looked up rather than accepted. A client-
 * supplied name is used only when the lookup cannot answer, and only if it could plausibly be a
 * name at all.
 *
 * This module has NO ACCESS TO THE ACCOUNT NUMBER, deliberately. The old fallback is not
 * prevented by a check that could be edited away — it is unreachable, because the value is not in
 * scope. That is the whole reason this is a separate function rather than a tidier expression
 * inline in the route.
 */

/** The shape `transfers.getBanks()` returns. */
export interface BankRef {
  code: string;
  name: string;
}

/**
 * The longest bank name that will be stored or printed.
 *
 * A cap because the fallback path accepts a client-supplied string into a NOT NULL `text` column
 * that is rendered on a receipt and an emailed PDF. Nigeria's longest institution names run to
 * about fifty characters ("Nigerian Interbank Settlement System"), so this is generous for real
 * data and still refuses a client that posts a kilobyte into a receipt row.
 */
export const MAX_BANK_NAME_CHARS = 64;

/**
 * Last resort, when neither the provider's list nor the client can name the institution.
 *
 * The bank code, labelled as one. It identifies the destination institution unambiguously, it is
 * the exact value support needs in order to look the bank up, and it cannot be mistaken for an
 * account number — which is the specific confusion that produced this module. Deliberately not
 * "Unknown bank": the bank is not unknown, its NAME is, and those are different statements to put
 * on a receipt.
 */
export function bankCodePlaceholder(bankCode: string): string {
  return `Bank code ${bankCode.trim()}`;
}

/**
 * Could this string be an institution's name?
 *
 * The guard is "contains at least one letter". That is what separates a name from every numeric
 * identifier in this domain — account numbers, bank codes, NIBSS codes, amounts, references — and
 * it is checked on the CLIENT-SUPPLIED value specifically, because the original defect was a
 * ten-digit account number arriving in a field that renders as a bank name. A client that sends
 * digits for a bank name is not describing a bank, whether by bug or on purpose.
 *
 * Rejecting on "digits only" rather than "looks like an account number" on purpose: pinning it to
 * ten digits, or to a NUBAN pattern, would accept `11000113035` and `110-001-1303` — the same
 * mistake wearing a hat.
 */
function couldBeABankName(value: string): boolean {
  return /\p{L}/u.test(value);
}

/**
 * Trim, collapse runs of whitespace, and cap.
 *
 * Whitespace collapsing is not cosmetic: these values are rendered into HTML email where a newline
 * inside a table cell is invisible, so `"GT\n\nBank"` would silently print as `"GT Bank"` in one
 * client and `"GTBank"` in another. Normalising once here means the stored value and every rendered
 * copy of it agree.
 */
function tidy(value: string): string {
  return value.trim().replace(/\s+/g, " ").slice(0, MAX_BANK_NAME_CHARS).trim();
}

/**
 * Choose the bank name to record and display. Pure, so the decision is testable without a
 * provider, a token or a network.
 *
 * Precedence, in order:
 *   1. The provider's own list, matched on `bankCode`. Authoritative — this is the same list the
 *      customer picked from, so it is also the name they expect to read back.
 *   2. The client's `bankName`, if it could be a name at all. A hint, honoured only because a
 *      transfer must not be labelled worse than it has to be when the list is briefly unreadable.
 *   3. `Bank code <code>`.
 *
 * @param bankCode      The validated destination bank code from the request.
 * @param banks         The provider's list. Pass `[]` when it could not be read — the function
 *                      treats an empty list as "no answer available", never as "no such bank".
 * @param clientSupplied Whatever arrived as `req.body.bankName`. Typed `unknown` because it is
 *                      request input: a client can send a number, an array or an object, and a
 *                      `String(...)` coercion would have cheerfully produced "[object Object]" as
 *                      a bank name on a receipt.
 */
export function pickBankName(
  bankCode: string,
  banks: readonly BankRef[],
  clientSupplied?: unknown,
): string {
  const code = String(bankCode ?? "").trim();

  /*
   * Case-insensitive, because the codes on this path are not always the provider's six digits.
   * The transfer screens send placeholder codes like `pulsepay` for accounts they believe are
   * internal, and those reach here with whatever casing the client used.
   */
  const match = banks.find(
    (b) => typeof b?.code === "string" && b.code.trim().toLowerCase() === code.toLowerCase(),
  );
  if (match && typeof match.name === "string") {
    const name = tidy(match.name);
    /*
     * Even the provider's own list is checked for a usable name. `parseBankList` already drops
     * entries missing a name, so this cannot currently fire — but this function's contract is
     * "never return something that is not a name", and a contract that depends on a caller three
     * modules away continuing to filter correctly is not a contract.
     */
    if (name && couldBeABankName(name)) return name;
  }

  if (typeof clientSupplied === "string") {
    const hint = tidy(clientSupplied);
    if (hint && couldBeABankName(hint)) return hint;
  }

  return bankCodePlaceholder(code);
}

/**
 * `pickBankName`, with the provider list fetched.
 *
 * ## Why a provider call is acceptable here, and why it cannot fail the transfer
 *
 * `getBanks()` is cached for 24 hours, and in practice the cache is already warm for the very
 * customer making the transfer: the bank dropdown they just used is served by
 * `GET /api/transfers/banks`, which fills the same cache. So the common case is a map lookup.
 *
 * The uncommon case — a cold cache, or 9PSB unreachable — must not matter, because this is a
 * DISPLAY LABEL and it is being resolved on a path that is about to move money. `loadBanks`
 * throwing degrades to the client's hint or the bank code; it never propagates. Letting a receipt
 * caption take down a payout would be a worse bug than the one this file fixes.
 *
 * `loadBanks` is injected rather than imported so this can be tested against a list, an empty list
 * and a rejection without touching the 9PSB module or its token handling.
 */
export async function resolveRecipientBankName(opts: {
  bankCode: string;
  clientSupplied?: unknown;
  loadBanks: () => Promise<readonly BankRef[]>;
}): Promise<string> {
  let banks: readonly BankRef[] = [];
  try {
    banks = (await opts.loadBanks()) ?? [];
  } catch (err) {
    console.error(
      `[Transfer] could not read the bank list to name bank code ${opts.bankCode}; ` +
        `falling back to the submitted name or the code itself: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return pickBankName(opts.bankCode, banks, opts.clientSupplied);
}

/**
 * Is this stored "bank name" actually just the account number?
 *
 * For rows written BEFORE the fix above. `bank_transfers.recipient_bank_name` is a settled record
 * on a financial row and is deliberately NOT rewritten — the standing rule on this codebase is
 * that historical financial records are not edited to make today's code look tidier. But nothing
 * requires a receipt to keep PRINTING the bad value, and every one of those rows carries the
 * account number alongside it, so the two can be compared at render time.
 *
 * Used by the receipt renderer to drop the row rather than show a customer their own account
 * number captioned "Recipient bank". Dropping it is honest: the field is optional in that
 * template already, and no bank row is strictly better than a wrong one.
 *
 * Also true for a digits-only value that does not match — `1100011303` is not a bank name whatever
 * account it belongs to.
 */
export function isNotABankName(bankName: string | null | undefined): boolean {
  if (typeof bankName !== "string") return true;
  const value = bankName.trim();
  if (!value) return true;
  return !couldBeABankName(value);
}
