import { and, eq, ne, or } from "drizzle-orm";
import {
  qrMerchants,
  savedBeneficiaries,
  users,
  virtualAccounts,
  virtualCards,
} from "@workspace/db";
import { db as defaultDb } from "./db";
import type { NameTriple } from "./nameChangeSchedule";
import { cancelNamePatch } from "./nameChangeSchedule";
import { describeNameSurfaces, type NameSurfaceOutcome } from "./nameSurfaces";

type Database = typeof defaultDb;

export function applyNamePatch(name: NameTriple, now: Date = new Date()): Record<string, unknown> {
  return {
    firstName: name.firstName,
    middleName: name.middleName,
    lastName: name.lastName,
    ...cancelNamePatch(),
    updatedAt: now,
  };
}

export function allAccountsWithName(
  raw: string | null | undefined,
  accountNumber: string,
  accountName: string,
): string | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;

  let changed = false;
  const next = parsed.map((entry) => {
    if (!entry || typeof entry !== "object") return entry;
    const row = entry as Record<string, unknown>;
    if (String(row.accountNumber ?? "") !== accountNumber) return entry;
    if (String(row.accountName ?? "") === accountName) return entry;
    changed = true;
    return { ...row, accountName };
  });

  return changed ? JSON.stringify(next) : null;
}

export interface MirrorWalletNameResult {
  columnUpdated: boolean;
  blobUpdated: boolean;
}

export async function mirrorWalletName(
  input: { accountNumber: string; heldName: string; db?: Database },
): Promise<MirrorWalletNameResult> {
  const db = input.db ?? defaultDb;
  const heldName = input.heldName.trim();
  if (!heldName) return { columnUpdated: false, blobUpdated: false };

  const [row] = await db
    .select({
      id: virtualAccounts.id,
      accountName: virtualAccounts.accountName,
      allAccounts: virtualAccounts.allAccounts,
    })
    .from(virtualAccounts)
    .where(eq(virtualAccounts.accountNumber, input.accountNumber));
  if (!row) return { columnUpdated: false, blobUpdated: false };

  const nextBlob = allAccountsWithName(row.allAccounts, input.accountNumber, heldName);
  const columnNeedsUpdate = row.accountName !== heldName;
  if (!columnNeedsUpdate && nextBlob === null) {
    return { columnUpdated: false, blobUpdated: false };
  }

  await db
    .update(virtualAccounts)
    .set({
      ...(columnNeedsUpdate ? { accountName: heldName } : {}),
      ...(nextBlob !== null ? { allAccounts: nextBlob } : {}),
    })
    .where(eq(virtualAccounts.id, row.id));

  return { columnUpdated: columnNeedsUpdate, blobUpdated: nextBlob !== null };
}

export interface ApplyNameNowDeps {
  db?: Database;
  now?: Date;
  resync?(input: { userId: string; tier: number }): Promise<void> | void;
  onStaleSurface?(input: { userId: string; surface: string }): void;
}

export interface ApplyNameNowResult {
  applied: boolean;
  wallet: MirrorWalletNameResult;
  /**
   * Number of other customers' saved beneficiary rows rewritten to the new name. Null when nobody
   * has this customer saved; `false` when the update failed.
   */
  beneficiariesMirrored: number | false | null;
  /**
   * Whether the QR settlement account name was mirrored. Null when the customer has no QR merchant,
   * so "nothing to update" is not reported as a failure.
   */
  qrSettlementMirrored: boolean | null;
  /** Every surface, and whether it now carries the new name. See nameSurfaces.ts. */
  surfaces: NameSurfaceOutcome[];
}

/**
 * Put the wallet's new name on the QR merchant's settlement record.
 *
 * `qr_merchants.account_no` is the same 9PSB wallet as `virtual_accounts`, so `account_name` must
 * match it. `qr_merchants.name` is left alone: it is the name 9PSB recorded at merchant
 * registration, and the schema keeps it so a mismatch stays visible.
 */
export async function mirrorQrSettlementName(
  input: { userId: string; accountNumber: string; heldName: string; db?: Database },
): Promise<boolean | null> {
  const db = input.db ?? defaultDb;
  const heldName = input.heldName.trim();
  if (!heldName) return null;

  const [row] = await db
    .select({ id: qrMerchants.id, accountName: qrMerchants.accountName })
    .from(qrMerchants)
    .where(and(eq(qrMerchants.userId, input.userId), eq(qrMerchants.accountNo, input.accountNumber)));

  if (!row) return null;
  if (row.accountName === heldName) return true;

  await db
    .update(qrMerchants)
    .set({ accountName: heldName, updatedAt: new Date() })
    .where(eq(qrMerchants.id, row.id));

  return true;
}

/**
 * Put the customer's new name into every other customer's saved beneficiary list.
 *
 * `saved_beneficiaries.account_name` is a cached name-enquiry result, so once 9PSB rename the
 * account every stored copy is out of date. The transfer-completion refresh only runs after money
 * moves and stores `firstName` alone, so it cannot be relied on.
 *
 * Scoped to this account number at this bank, because a NUBAN is not unique across banks.
 */
export async function mirrorBeneficiaryName(
  input: { accountNumber: string; heldName: string; bankCode?: string | null; db?: Database },
): Promise<number | null> {
  const db = input.db ?? defaultDb;
  const heldName = input.heldName.trim();
  if (!heldName) return null;

  const sameAccount = and(
    eq(savedBeneficiaries.accountNumber, input.accountNumber),
    // Rows saved by an internal transfer are ours by construction; an external row is only the same
    // person if it also names the bank the wallet lives at.
    input.bankCode
      ? or(
          eq(savedBeneficiaries.transferType, "internal"),
          eq(savedBeneficiaries.bankCode, input.bankCode),
        )
      : eq(savedBeneficiaries.transferType, "internal"),
  );

  const existing = await db
    .select({ id: savedBeneficiaries.id })
    .from(savedBeneficiaries)
    .where(sameAccount)
    .limit(1);
  // Nobody has this customer saved. Nothing to update, and nothing to report either way.
  if (existing.length === 0) return null;

  const updated = await db
    .update(savedBeneficiaries)
    .set({ accountName: heldName })
    .where(and(sameAccount, ne(savedBeneficiaries.accountName, heldName)))
    .returning({ id: savedBeneficiaries.id });

  return updated.length;
}

export async function applyNameChangeNow(
  input: {
    userId: string;
    name: NameTriple;
    kycTier?: number | null;
    providerHeldName?: string | null;
    accountNumber?: string | null;
    extraPatch?: Record<string, unknown>;
  },
  deps: ApplyNameNowDeps = {},
): Promise<ApplyNameNowResult> {
  const db = deps.db ?? defaultDb;
  const now = deps.now ?? new Date();

  await db
    .update(users)
    .set({ ...(input.extraPatch ?? {}), ...applyNamePatch(input.name, now) })
    .where(eq(users.id, input.userId));

  let wallet: MirrorWalletNameResult = { columnUpdated: false, blobUpdated: false };
  let walletMirrored: boolean | null = false;
  let qrSettlementMirrored: boolean | null = null;
  let beneficiariesMirrored: number | false | null = null;

  /*
   * Look up whether the customer has a wallet and at which bank. `input.accountNumber` is only
   * supplied for a current-provider account, so it cannot answer this. A failed lookup falls back to
   * the conservative answer.
   */
  let hasWallet = !!input.accountNumber;
  let walletBankCode: string | null = null;
  try {
    const rows = await db
      .select({ id: virtualAccounts.id, bankCode: virtualAccounts.bankCode })
      .from(virtualAccounts)
      .where(eq(virtualAccounts.userId, input.userId))
      .limit(1);
    hasWallet = rows.length > 0;
    walletBankCode = rows[0]?.bankCode ?? null;
  } catch {
    /* keep the fallback */
  }

  if (input.providerHeldName && input.accountNumber) {
    try {
      wallet = await mirrorWalletName({
        accountNumber: input.accountNumber,
        heldName: input.providerHeldName,
        db,
      });
      /*
       * Mirrored means the stored copy now equals the provider's, including when nothing needed
       * writing. `columnUpdated: false` is not a failure.
       */
      walletMirrored = true;
    } catch {
      walletMirrored = false;
      deps.onStaleSurface?.({ userId: input.userId, surface: "virtual_accounts.account_name" });
    }

    if (walletMirrored) {
      try {
        qrSettlementMirrored = await mirrorQrSettlementName({
          userId: input.userId,
          accountNumber: input.accountNumber,
          heldName: input.providerHeldName,
          db,
        });
      } catch {
        qrSettlementMirrored = false;
        deps.onStaleSurface?.({ userId: input.userId, surface: "qr_merchants.account_name" });
      }

      try {
        beneficiariesMirrored = await mirrorBeneficiaryName({
          accountNumber: input.accountNumber,
          heldName: input.providerHeldName,
          bankCode: walletBankCode,
          db,
        });
      } catch {
        // `false`, not 0, so a failed rewrite never reads as "nothing needed rewriting".
        beneficiariesMirrored = false;
        deps.onStaleSurface?.({ userId: input.userId, surface: "saved_beneficiaries.account_name" });
      }
    }
  } else if (!hasWallet) {
    // No wallet, so no wallet name. Not an outstanding item.
    walletMirrored = null;
  } else {
    // The bank has not renamed the wallet, so report it as stale rather than mirror. See nameSurfaces.ts.
    deps.onStaleSurface?.({ userId: input.userId, surface: "virtual_accounts.account_name" });
  }

  /*
   * Only report a card reissue as outstanding if the customer holds a card. Best-effort; a failed
   * read omits it.
   */
  let hasCard = false;
  try {
    const cards = await db
      .select({ id: virtualCards.id })
      .from(virtualCards)
      .where(eq(virtualCards.userId, input.userId))
      .limit(1);
    hasCard = cards.length > 0;
  } catch {
    hasCard = false;
  }

  if (hasCard) {
    deps.onStaleSurface?.({ userId: input.userId, surface: "virtual_cards.name_on_card" });
  }

  await deps.resync?.({ userId: input.userId, tier: input.kycTier ?? 0 });

  return {
    applied: true,
    wallet,
    beneficiariesMirrored,
    qrSettlementMirrored,
    surfaces: describeNameSurfaces({
      users: true,
      walletMirrored,
      qrMirrored: qrSettlementMirrored,
      beneficiariesMirrored,
      hasCard,
    }),
  };
}

export function intendedNameFrom(
  patch: { firstName?: string; middleName?: string | null; lastName?: string },
  current: { firstName?: string | null; middleName?: string | null; lastName?: string | null },
): NameTriple {
  return {
    firstName: patch.firstName ?? current.firstName ?? "",
    middleName: patch.middleName !== undefined ? patch.middleName : (current.middleName ?? null),
    lastName: patch.lastName ?? current.lastName ?? "",
  };
}
