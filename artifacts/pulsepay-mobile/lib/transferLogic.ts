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
    if (!b.recipientBankCode) continue; // external only
    if (!b.recipientAccountNumber.startsWith(digits)) continue;
    const key = `${b.recipientAccountNumber}:${b.recipientBankCode}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(b);
    if (out.length >= limit) break;
  }
  return out;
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
export function validateTransferAmount(
  raw: string,
  availableBalance: number | null | undefined,
  minNgn = 10,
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
  if (typeof availableBalance === "number" && value > availableBalance) {
    return {
      ok: false,
      code: "insufficient",
      message: `That is more than your balance of ₦${availableBalance.toLocaleString("en-NG", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}.`,
    };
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
