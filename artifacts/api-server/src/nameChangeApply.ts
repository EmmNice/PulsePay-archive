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
   * How many other customers' saved beneficiary rows were rewritten to the new name. Null when
   * nobody has this customer saved, which is not the same as having failed to update them, which is
   * `false`.
   */
  beneficiariesMirrored: number | false | null;
  /**
   * Whether the QR settlement account name was mirrored. Null when the customer has no QR merchant.
   *
   * Null rather than false on purpose: "there is nothing to update" and "there was something and it
   * did not update" are different facts, and reporting the first as a failure would bury the second.
   */
  qrSettlementMirrored: boolean | null;
  /** Every surface, and whether it now carries the new name. See nameSurfaces.ts. */
  surfaces: NameSurfaceOutcome[];
}

/**
 * Put the wallet's new name on the QR merchant's settlement record.
 *
 * `qr_merchants.account_no` is the same 9PSB wallet as `virtual_accounts`, so its `account_name` is
 * the same name and was drifting for no reason — a customer who renamed kept the old name on their QR
 * settlement record indefinitely, because nothing updated it.
 *
 * `qr_merchants.name` is deliberately NOT touched: that is the name 9PSB recorded when the merchant
 * was registered, and the schema says to keep it so a mismatch stays visible.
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
 * Put the customer's new name into every OTHER customer's saved beneficiary list.
 *
 * `saved_beneficiaries.account_name` is a cached name-enquiry result, not a historical record: it is
 * there so somebody can recognise who they are paying. Once 9PSB have renamed the account, a fresh
 * enquiry returns the new name, so every stored copy is simply out of date — and a payer looking at a
 * name the bank no longer returns has every reason to think they have the wrong account.
 *
 * It was previously left to heal itself "the next time they resolve the account". It does not:
 *   - for an internal beneficiary the refresh happens in the transfer-completion handler, so the
 *     stale name is on screen throughout the flow where they pick the person and confirm, and only
 *     corrects AFTER the money has moved;
 *   - and that write stores `firstName` alone, so a surname change never propagates at all.
 *
 * Scoped to this account number at this bank. A ten-digit NUBAN is not globally unique across banks,
 * and renaming a stranger's beneficiary at another bank would be far worse than a stale one.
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
   * Does this customer have a wallet at all, and which bank is it at?
   *
   * Asked rather than inferred from `input.accountNumber`, which the caller only supplies for a
   * current-provider account. Without this, a customer with no wallet was told their wallet name
   * still showed the old name — an outstanding item pointing at nothing, which is how a report full of
   * noise stops being read. A failed lookup falls back to the conservative answer.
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
       * Mirrored means the stored copy now equals what the provider holds — which includes the case
       * where it already did and nothing was written. `columnUpdated: false` is not a failure; it
       * means there was nothing to change.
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
        // `false`, not 0 — "the rewrite failed" must never read as "nothing needed rewriting".
        beneficiariesMirrored = false;
        deps.onStaleSurface?.({ userId: input.userId, surface: "saved_beneficiaries.account_name" });
      }
    }
  } else if (!hasWallet) {
    // No wallet, so no wallet name. Not an outstanding item.
    walletMirrored = null;
  } else {
    // There is a wallet and the bank has not renamed it, so there is nothing truthful to mirror.
    // Reported rather than forced — see nameSurfaces.ts.
    deps.onStaleSurface?.({ userId: input.userId, surface: "virtual_accounts.account_name" });
  }

  /*
   * Does this customer hold a card whose face keeps the old name?
   *
   * Asked rather than assumed, so the report does not list a card reissue as outstanding work for
   * somebody who has no card. Best-effort: a failed read makes the report slightly conservative,
   * which is the safe direction.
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
