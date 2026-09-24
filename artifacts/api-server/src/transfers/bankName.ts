export interface BankRef {
  code: string;
  name: string;
}

export const MAX_BANK_NAME_CHARS = 64;

export function bankCodePlaceholder(bankCode: string): string {
  return `Bank code ${bankCode.trim()}`;
}

function couldBeABankName(value: string): boolean {
  return /\p{L}/u.test(value);
}

function tidy(value: string): string {
  return value.trim().replace(/\s+/g, " ").slice(0, MAX_BANK_NAME_CHARS).trim();
}

export function pickBankName(
  bankCode: string,
  banks: readonly BankRef[],
  clientSupplied?: unknown,
): string {
  const code = String(bankCode ?? "").trim();

  const match = banks.find(
    (b) => typeof b?.code === "string" && b.code.trim().toLowerCase() === code.toLowerCase(),
  );
  if (match && typeof match.name === "string") {
    const name = tidy(match.name);
    if (name && couldBeABankName(name)) return name;
  }

  if (typeof clientSupplied === "string") {
    const hint = tidy(clientSupplied);
    if (hint && couldBeABankName(hint)) return hint;
  }

  return bankCodePlaceholder(code);
}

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

export function isNotABankName(bankName: string | null | undefined): boolean {
  if (typeof bankName !== "string") return true;
  const value = bankName.trim();
  if (!value) return true;
  return !couldBeABankName(value);
}
