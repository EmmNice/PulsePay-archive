/**
 * Pure helpers for the bank-transfer screen: bank search, beneficiary
 * prefix-matching, and amount validation.
 *
 * These live apart from `app/send-external.tsx` for the usual reason — the screen
 * imports `react-native` and cannot be unit-tested, while a wrong bank filter or a
 * beneficiary suggestion that leaks the full account number is exactly the kind of
 * thing that must be tested. No `react-native`/`expo-*` imports here.
 */

import { bankShortLabel, bankTile } from '@workspace/nigeria';

export interface BankOption {
  code: string;
  name: string;
}

export interface Beneficiary {
  recipientAccountNumber: string;
  recipientAccountName: string;
  recipientBankCode: string;
  recipientBankName: string;
  transferType?: string;
  useCount?: number;
  createdAt?: string;
}

/**
 * Filter the bank list by a free-text query.
 *
 * Case- and whitespace-insensitive, matched anywhere in the name (not just the
 * start) because customers type "gtb", "guaranty", or "zenith" interchangeably and
 * a start-only match would hide "Guaranty Trust" when they type "trust". An empty
 * query returns the whole list unchanged.
 */
export function filterBanks(banks: BankOption[], query: string): BankOption[] {
  const q = query.trim().toLowerCase();
  if (!q) return banks;
  return banks.filter((b) => b.name.toLowerCase().includes(q));
}

/**
 * Suggest saved beneficiaries whose account number STARTS WITH what has been typed.
 *
 * The point is that a customer should not have to type all ten digits of a person
 * they have paid before: a prefix is enough to surface them, and picking one fills
 * the number, the bank and the name in one tap.
 *
 * Rules:
 *  - Only EXTERNAL beneficiaries (those with a bank code) — an internal PulsePay
 *    recipient is not reachable through the bank-transfer form.
 *  - Requires at least one typed digit, and stops suggesting once the full ten are
 *    entered (at that point the live name lookup takes over).
 *  - De-duplicates by account+bank, keeping the most-used, so the same person saved
 *    twice does not appear twice.
 */
/**
 * Is this saved recipient a PulsePay wallet rather than an account at another bank?
 *
 * ## Why this is one exported function and not three inline checks
 *
 * It used to be three, and they did not agree. `beneficiaryDestination` got it right —
 * `transferType === "internal"`, or a bank code of `"pulsepay"` or `"internal"`.
 * `matchBeneficiaries` got it wrong in a way no test could see, and the Bank Transfer
 * screen's recents strip did not check at all.
 *
 * `matchBeneficiaries` said, in full: `if (!b.recipientBankCode) continue; // external only`.
 * That tests for an EMPTY bank code. The internal transfer route writes
 * `bankCode: "pulsepay"` (routes.ts) and the column's schema default is `"internal"` —
 * both truthy — so every internal recipient sailed through a filter whose comment said it
 * excluded them. Its unit test passed because the fixture used
 * `recipientBankCode: ''`, a shape the server has never written. The test was checking
 * invented data, so the filter was verified against a case that cannot occur and untested
 * against the only case that does.
 *
 * Three signals rather than one, because three different writers fill these columns and a
 * row saved by an older build may carry only some of them:
 *
 *   transferType === "internal"   set explicitly by the internal transfer route
 *   bankCode === "pulsepay"       what that route writes into bank_code
 *   bankCode === "internal"       the schema default, for rows written before either
 *
 * Deliberately NOT the account-number prefix. PulsePay's own accounts are 9PSB-issued and
 * start 1100, which is tempting and wrong twice over: one of the reported rows was
 * 1003•••691 and is internal, and any other bank's NUBAN beginning 1100 would be
 * misclassified into a wallet transfer that would fail.
 */
export function isInternalBeneficiary(b: Beneficiary): boolean {
  const code = String(b.recipientBankCode ?? "").trim().toLowerCase();
  return (
    String(b.transferType ?? "").toLowerCase() === "internal" ||
    code === "pulsepay" ||
    code === "internal"
  );
}

export function matchBeneficiaries(
  beneficiaries: Beneficiary[],
  typed: string,
  limit = 4,
): Beneficiary[] {
  const digits = typed.replace(/\D/g, "");
  // 1..10 inclusive: a fully-typed number that matches a saved recipient still gets
  // offered, because tapping it is what fills the BANK — and without a bank the live
  // name lookup cannot run at all. The screen stops showing these once a bank is
  // chosen or a name is confirmed.
  if (digits.length < 1 || digits.length > 10) return [];

  const seen = new Set<string>();
  const out: Beneficiary[] = [];
  const ranked = [...beneficiaries].sort((a, b) => (b.useCount ?? 0) - (a.useCount ?? 0));

  for (const b of ranked) {
    /*
     * External only, and now actually so. This was `if (!b.recipientBankCode) continue`,
     * which tested for an empty bank code while the server writes "pulsepay" — see
     * `isInternalBeneficiary`. A PulsePay wallet is not reachable through the
     * bank-transfer form, so offering one here fills the form with a bank code no NIP
     * rail will accept.
     */
    if (isInternalBeneficiary(b)) continue;
    if (!b.recipientBankCode) continue;
    if (!b.recipientAccountNumber.startsWith(digits)) continue;
    const key = `${b.recipientAccountNumber}:${b.recipientBankCode}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(b);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * The people this customer actually pays, for the top of the Send money screen.
 *
 * ## Why this is not `matchBeneficiaries`
 *
 * That one answers "who might this half-typed account number be", which is only useful once the
 * customer has already decided to type an account number. This answers the question they arrive
 * with: *send money to someone I have paid before*. Same table, opposite direction — and the table
 * has been filled in on every successful transfer since it was created, read by nothing but a
 * typeahead and the fraud engine.
 *
 * ## The rules
 *
 *  - INTERNAL RECIPIENTS INCLUDED. `matchBeneficiaries` excludes them because a PulsePay wallet is
 *    not reachable through the bank-transfer form; here they are the best entries in the list,
 *    because sending to them is instant and free. Their rows have been written all along
 *    (`transferType: "internal"`) and nothing has ever displayed one.
 *  - Order is the server's: `ORDER BY last_used_at DESC`, i.e. most recent first. NOT by
 *    `useCount` — "who did I pay last" is a better prediction of the next transfer than "who have
 *    I paid most", and a landlord paid monthly should not sit permanently below a friend paid
 *    twice in one week two years ago.
 *  - De-duplicated by account number, because that is the unique index the rows are written under;
 *    the first occurrence wins, which is the most recent.
 *  - A row with no name is dropped. The chip is a name and a masked number, and one showing only
 *    digits tells the customer nothing they can recognise.
 */
export function recentBeneficiaries(beneficiaries: Beneficiary[], limit = 6): Beneficiary[] {
  const seen = new Set<string>();
  const out: Beneficiary[] = [];

  for (const b of beneficiaries) {
    const account = String(b.recipientAccountNumber ?? "").replace(/\D/g, "");
    if (!account) continue;
    if (!String(b.recipientAccountName ?? "").trim()) continue;
    if (seen.has(account)) continue;
    seen.add(account);
    out.push(b);
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Which transfer screen a saved recipient belongs on, and what to prefill.
 *
 * A chip that dropped the customer on an empty form would be a shortcut to nothing: the whole value
 * is that one tap replaces choosing a bank, typing ten digits and waiting for a name lookup.
 *
 * The internal/external split is decided from the stored row rather than guessed from the bank name,
 * and it is checked three ways because three different writers have filled this column: the internal
 * transfer route writes `bankCode: "pulsepay"`, the schema default is `"internal"`, and
 * `transferType` is set explicitly by both routes. Getting it wrong sends somebody to the
 * bank-transfer form for a PulsePay wallet, where the account lookup would offer to redirect them
 * back — a loop with a name resolution in the middle of it.
 */
export function beneficiaryDestination(b: Beneficiary): {
  pathname: "/send-internal" | "/send-external";
  params: Record<string, string>;
} {
  if (isInternalBeneficiary(b)) {
    return { pathname: "/send-internal", params: { account: b.recipientAccountNumber } };
  }

  return {
    pathname: "/send-external",
    params: {
      account: b.recipientAccountNumber,
      /*
       * The bank code AND its name. The code is what the transfer is sent with; the name is what
       * the form displays, and the screen has no way to look one up from the other without the bank
       * list having loaded — which would leave the field reading as empty for a moment on exactly
       * the path that exists to avoid filling fields in.
       */
      bank: b.recipientBankCode,
      bankName: b.recipientBankName ?? "",
      /*
       * The saved name, shown immediately and then CONFIRMED by the screen's own lookup. It is not
       * treated as authoritative: an account can be closed or reassigned, and the name that
       * actually appears on the review sheet is the one the bank returns.
       */
      name: b.recipientAccountName,
    },
  };
}

/** Mask an account number for display in a suggestion row: 1234•••901. */
export function maskAccountForDisplay(accountNumber: string): string {
  const s = accountNumber.replace(/\D/g, "");
  if (s.length <= 6) return s;
  return `${s.slice(0, 4)}•••${s.slice(-3)}`;
}

export type AmountError =
  | { ok: true }
  | { ok: false; code: "empty" | "not_a_number" | "too_small" | "too_precise" | "insufficient"; message: string };

/**
 * Validate the amount BEFORE the PIN step, so the customer is told on the form —
 * not after authenticating — that ₦0, "abc", ₦5.999 or more than they hold cannot
 * be sent. The floor and the two-decimal rule mirror the server
 * (`/api/transfers/*` reject `< 10` and `> 2` decimal places); doing it here too
 * turns a round-trip rejection into instant feedback, it does not replace the
 * server check.
 */
/**
 * @param minNgn   The floor, as reported by the SERVER. Required — see below.
 * @param feeNgn   The fee the server will add, so the balance check covers what actually leaves.
 *
 * ## Why `minNgn` no longer has a default
 *
 * It defaulted to `10` while the server refuses anything under `₦100`, and
 * `send-external.tsx` called this without passing one. So a ₦50 transfer passed here, the PIN
 * sheet opened, the customer typed their transfer PIN, and only then did the server answer
 * "Minimum transfer amount is ₦100". The comment at that call site claimed it "mirrors the
 * server's floor"; it mirrored a number ten times smaller.
 *
 * A PIN entry is not free. Four wrong transaction PINs pause money-out for 24 hours, so a floor
 * the client gets wrong spends the customer's attempt budget on a transfer that could never have
 * succeeded. The card funding screen carries a comment about this exact hazard after the same bug
 * was fixed there.
 *
 * There is no safe default: `10` disagreed with the server, and hardcoding `100` would put a
 * second copy of an operator-changeable rule in a shipped bundle. So callers must pass the figure
 * the server reported, and a caller that has not got it yet must not call this at all — it must
 * wait, rather than validate against a guess.
 *
 * ## Why the balance check includes the fee
 *
 * It compared `value > availableBalance`, but what leaves the wallet is `value + fee`. A customer
 * with ₦120 sending ₦100 passed here and was then refused by the server for insufficient balance
 * — authorise first, refuse after, exactly like the floor. Compared in exact kobo, because this
 * decides whether a customer is allowed to proceed and a rounding artefact must not.
 */
export function validateTransferAmount(
  raw: string,
  availableBalance: number | null | undefined,
  minNgn: number,
  feeNgn = 0,
): AmountError {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return { ok: false, code: "empty", message: "Enter an amount." };

  const value = Number(trimmed);
  if (!Number.isFinite(value) || value <= 0) {
    return { ok: false, code: "not_a_number", message: "Enter a valid amount." };
  }
  if (value < minNgn) {
    return { ok: false, code: "too_small", message: `The minimum transfer is ₦${minNgn}.` };
  }
  const decimals = trimmed.includes(".") ? trimmed.split(".")[1].length : 0;
  if (decimals > 2) {
    return { ok: false, code: "too_precise", message: "Enter naira and kobo — at most two decimal places." };
  }
  if (typeof availableBalance === "number") {
    // Kobo integers: `100.10 + 50` in float is 150.10000000000002, and a customer holding exactly
    // ₦150.10 must not be refused their own balance.
    const needKobo = Math.round(value * 100) + Math.round(feeNgn * 100);
    const haveKobo = Math.round(availableBalance * 100);
    if (needKobo > haveKobo) {
      const need = (needKobo / 100).toLocaleString("en-NG", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
      const have = availableBalance.toLocaleString("en-NG", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
      return {
        ok: false,
        code: "insufficient",
        /*
         * Names the TOTAL, not the amount. "That is more than your balance of ₦120.00" is
         * bewildering when you typed ₦100 and hold ₦120 — the missing ₦50 is the fee, and the
         * sentence has to say so or the customer cannot act on it.
         */
        message:
          feeNgn > 0
            ? `This costs ₦${need} including the ₦${feeNgn.toLocaleString("en-NG")} fee, which is more than your balance of ₦${have}.`
            : `That is more than your balance of ₦${have}.`,
      };
    }
  }
  return { ok: true };
}

/*
 * ─── Display helpers for the recent-recipients strip ────────────────────────
 *
 * The strip shows a recipient as a circle, a first name and a bank tag, which means
 * turning two provider strings — a full account name and a full institution name —
 * into something that fits under a 52px avatar. Both live here, as pure functions,
 * because the alternative is a `.split(' ')[0]` inline in the JSX that nothing tests
 * and that breaks on the first single-word account name.
 */

/**
 * The abbreviation Nigerians actually use for a bank, for the tag under an avatar.
 *
 * ## Now a delegate, and why
 *
 * The regex table and the noise list that used to be here have moved to
 * `@workspace/nigeria`'s `bankShortLabel`, because web was deriving the same thing
 * differently. `pulsepay-web/src/pages/Transfer.tsx` did an inline
 * `.replace(" Bank","").replace(" MFB","").replace(" Limited","")`, which turned
 * "Guaranty Trust Bank" into "Guaranty Trust" where this said "GTB" — one bank,
 * labelled two ways, in the same transfer flow on the two platforms.
 *
 * The shared table also carries each bank's brand colour, which is what lets the
 * tinted square in the bank picker and the badge on the recents strip show the bank's
 * own colour instead of the same PulsePay coral for every row. `bankBadge` below is
 * that, and it is re-exported from here so a screen needs one import for both.
 *
 * Kept as a named export rather than replaced at its call sites: this is the name the
 * screens and their tests already use, so re-pointing the implementation is a change
 * those tests can verify. Renaming it at every call site is a change they cannot.
 *
 * Returns an empty string for an empty input rather than a placeholder, so a caller
 * can decide whether to render the tag at all instead of drawing "—" under an avatar.
 */
export function bankShortCode(bankName: string | null | undefined, maxLength = 9): string {
  return bankShortLabel(bankName, maxLength);
}

/**
 * The tag AND the colours for a bank badge, from whatever the screen has to hand.
 *
 * A thin pass-through to the shared `bankTile`, exported here so `send-external.tsx`
 * keeps importing its display helpers from one place. It always returns a tile — an
 * unrecognised bank gets a derived tag on a neutral grey — so a caller never has to
 * decide what to draw when the lookup misses.
 */
export function bankBadge(
  input: { code?: string | null; name?: string | null },
  maxLength = 9,
) {
  return bankTile(input, maxLength);
}

/**
 * One or two initials for a recipient avatar.
 *
 * Account names arrive from the provider in every shape: "GODSON CHUKWUEMEKA",
 * "ADEYEMI, TOLA B.", or a single word. Takes the first letter of the first two
 * usable words, so a one-word name yields one initial rather than crashing on an
 * absent `[1]`.
 */
export function recipientInitials(accountName: string | null | undefined): string {
  const words = (accountName ?? "")
    .replace(/[^A-Za-z\s]/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return "?";
  const letters = words.slice(0, 2).map((w) => w[0]!.toUpperCase());
  return letters.join("");
}

/**
 * The name to write under an avatar in the recipients strip.
 *
 * First name only — a 52px tile cannot hold "GODSON CHUKWUEMEKA" and truncating the
 * whole string mid-surname ("GODSON CHUK…") is less legible than the first word on
 * its own. Title-cased, because providers return names in full caps and a row of
 * shouted names is what made the old suggestion list hard to scan.
 */
export function recipientShortName(accountName: string | null | undefined): string {
  const first = (accountName ?? "")
    .replace(/[^A-Za-z\s]/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)[0];
  if (!first) return "Recipient";
  return first.charAt(0).toUpperCase() + first.slice(1).toLowerCase();
}
