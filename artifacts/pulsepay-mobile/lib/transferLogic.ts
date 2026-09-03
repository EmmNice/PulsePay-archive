/**
 * Pure helpers for the bank-transfer screen: bank search, beneficiary
 * prefix-matching, and amount validation.
 *
 * These live apart from `app/send-external.tsx` for the usual reason — the screen
 * imports `react-native` and cannot be unit-tested, while a wrong bank filter or a
 * beneficiary suggestion that leaks the full account number is exactly the kind of
 * thing that must be tested. No `react-native`/`expo-*` imports here.
 */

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
 * A generic "first word, uppercased" rule gets most of the list right and is
 * catastrophically wrong for the handful everybody knows by an initialism:
 * "Guaranty Trust" is GTB, "United Bank for Africa" is UBA, and "First City
 * Monument Bank" is FCMB — none of which fall out of the first word. Those are
 * mapped explicitly; everything else is derived.
 *
 * Matching is done on a normalised, punctuation-free form so "GTBank Plc",
 * "Guaranty Trust Bank" and "gtbank" all land on the same entry.
 */
const BANK_SHORT_CODES: ReadonlyArray<readonly [RegExp, string]> = [
  [/guarantytrust|gtbank|^gtb/, "GTB"],
  [/unitedbankforafrica|^uba/, "UBA"],
  [/firstcitymonument|^fcmb/, "FCMB"],
  [/firstbankofnigeria|^firstbank/, "FIRSTBANK"],
  [/^stanbicibtc|stanbic/, "STANBIC"],
  [/standardchartered/, "STANCHART"],
  [/^ecobank/, "ECOBANK"],
  [/^fidelity/, "FIDELITY"],
  [/^zenith/, "ZENITH"],
  [/^access/, "ACCESS"],
  [/^union/, "UNION"],
  [/^sterling/, "STERLING"],
  [/^wema/, "WEMA"],
  [/^polaris/, "POLARIS"],
  [/^keystone/, "KEYSTONE"],
  [/^providus/, "PROVIDUS"],
  [/^kuda/, "KUDA"],
  [/^opay|paycom/, "OPAY"],
  [/^palmpay/, "PALMPAY"],
  [/^moniepoint/, "MONIEPOINT"],
  [/^9payment|^9psb/, "9PSB"],
  [/^jaiz/, "JAIZ"],
  [/^taj/, "TAJ"],
  [/^lotus/, "LOTUS"],
  [/^globus/, "GLOBUS"],
  [/^titan/, "TITAN"],
  [/^parallex/, "PARALLEX"],
  [/^premiumtrust/, "PREMIUM"],
  [/^signature/, "SIGNATURE"],
  [/^optimus/, "OPTIMUS"],
];

/** Words that carry no identity — stripped before deriving a code from the name. */
const BANK_NOISE = /\b(bank|plc|limited|ltd|nigeria|nig|microfinance|mfb|merchant|commercial|savings|and|of|for|the|company|co)\b/g;

/**
 * A short, recognisable tag for a bank — "GTB", "ACCESS", "MONIEPOINT".
 *
 * Returns an empty string for an empty input rather than a placeholder, so a caller
 * can decide whether to render the tag at all instead of drawing "—" under an avatar.
 */
export function bankShortCode(bankName: string | null | undefined, maxLength = 9): string {
  const raw = (bankName ?? "").trim();
  if (!raw) return "";

  const normalised = raw.toLowerCase().replace(/[^a-z0-9]/g, "");
  for (const [pattern, code] of BANK_SHORT_CODES) {
    // Capped on this path too. Applying `maxLength` only to the derived branch made the
    // parameter silently conditional on whether a bank happened to be in the map, so
    // `bankShortCode(name, 4)` returned "MONIEPOINT" for one bank and "SPAR" for another.
    if (pattern.test(normalised)) return code.slice(0, maxLength);
  }

  /*
   * Derived path. Strip the words shared by every institution, then take what is
   * left — usually one distinguishing word. If stripping removes everything (a bank
   * literally called "Commercial Bank"), fall back to the original first word so the
   * tag is never blank for a non-blank name.
   */
  const stripped = raw.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(BANK_NOISE, " ").trim();
  const source = stripped || raw.toLowerCase().replace(/[^a-z0-9\s]/g, " ").trim();
  const first = source.split(/\s+/).filter(Boolean)[0] ?? "";
  return first.toUpperCase().slice(0, maxLength);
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
