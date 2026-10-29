import { bankShortLabel, bankTile } from '@workspace/nigeria';

export interface BankOption {
  logoUrl?: string | null;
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

export function filterBanks(banks: BankOption[], query: string): BankOption[] {
  const q = query.trim().toLowerCase();
  if (!q) return banks;
  return banks.filter((b) => b.name.toLowerCase().includes(q));
}

// Banks most Nigerians send to, in the order a picker shows them. Each pattern picks the first
// list entry whose name matches, so near-duplicates in the provider list ("Kuda", "Kuda MFB") collapse.
const POPULAR_BANK_PATTERNS: Array<[string, RegExp]> = [
  ['OPay', /^opay\b/i],
  ['Moniepoint', /^moniepoint/i],
  ['PalmPay', /^palm\s?pay/i],
  ['Kuda', /^kuda/i],
  ['GTBank', /^(guaranty trust|gtbank|gt bank)/i],
  ['Access', /^access bank(?! diamond)/i],
  ['Zenith', /^zenith bank/i],
  ['UBA', /^(united bank for africa|uba\b)/i],
  ['First Bank', /^first bank/i],
];

export interface PopularBank {
  label: string;
  bank: BankOption;
}

export function popularBanks(banks: BankOption[]): PopularBank[] {
  const out: PopularBank[] = [];
  for (const [label, pattern] of POPULAR_BANK_PATTERNS) {
    const bank = banks.find((b) => pattern.test(b.name.trim()));
    if (bank) out.push({ label, bank });
  }
  return out;
}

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
  if (digits.length < 1 || digits.length > 10) return [];

  const seen = new Set<string>();
  const out: Beneficiary[] = [];
  const ranked = [...beneficiaries].sort((a, b) => (b.useCount ?? 0) - (a.useCount ?? 0));

  for (const b of ranked) {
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
      bank: b.recipientBankCode,
      bankName: b.recipientBankName ?? "",
      name: b.recipientAccountName,
    },
  };
}

export function maskAccountForDisplay(accountNumber: string): string {
  const s = accountNumber.replace(/\D/g, "");
  if (s.length <= 6) return s;
  return `${s.slice(0, 4)}•••${s.slice(-3)}`;
}

export type AmountError =
  | { ok: true }
  | { ok: false; code: "empty" | "not_a_number" | "too_small" | "too_precise" | "insufficient"; message: string };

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
        message:
          feeNgn > 0
            ? `This costs ₦${need} including the ₦${feeNgn.toLocaleString("en-NG")} fee, which is more than your balance of ₦${have}.`
            : `That is more than your balance of ₦${have}.`,
      };
    }
  }
  return { ok: true };
}

export function bankShortCode(bankName: string | null | undefined, maxLength = 9): string {
  return bankShortLabel(bankName, maxLength);
}

export function bankBadge(
  input: { code?: string | null; name?: string | null },
  maxLength = 9,
) {
  return bankTile(input, maxLength);
}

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

export function recipientShortName(accountName: string | null | undefined): string {
  const first = (accountName ?? "")
    .replace(/[^A-Za-z\s]/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)[0];
  if (!first) return "Recipient";
  return first.charAt(0).toUpperCase() + first.slice(1).toLowerCase();
}

/**
 * The Send Money search field.
 *
 * Narrows the recent recipients by name, account number or bank, so typing "dan" or "0123" finds
 * the person. Digits are compared without spaces or dashes.
 */
export function searchRecipients(beneficiaries: Beneficiary[], query: string): Beneficiary[] {
  const q = query.trim().toLowerCase();
  if (!q) return beneficiaries;
  const digits = q.replace(/[\s-]/g, "");
  return beneficiaries.filter((b) => {
    const name = String(b.recipientAccountName ?? "").toLowerCase();
    const bank = String(b.recipientBankName ?? "").toLowerCase();
    const account = String(b.recipientAccountNumber ?? "").replace(/\D/g, "");
    return name.includes(q) || bank.includes(q) || (/^\d+$/.test(digits) && account.includes(digits));
  });
}

/** A complete 10-digit account number typed into the search, ready to send to; otherwise null. */
export function accountFromQuery(query: string): string | null {
  const digits = query.replace(/[\s-]/g, "");
  return /^\d{10}$/.test(digits) ? digits : null;
}
