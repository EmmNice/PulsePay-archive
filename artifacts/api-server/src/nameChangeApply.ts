import { and, eq } from "drizzle-orm";
import { users, virtualAccounts } from "@workspace/db";
import { db as defaultDb } from "./db";
import type { NameTriple } from "./nameChangeSchedule";
import { cancelNamePatch } from "./nameChangeSchedule";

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
  if (input.providerHeldName && input.accountNumber) {
    try {
      wallet = await mirrorWalletName({
        accountNumber: input.accountNumber,
        heldName: input.providerHeldName,
        db,
      });
    } catch {
      deps.onStaleSurface?.({ userId: input.userId, surface: "virtual_accounts.account_name" });
    }
  } else {
    deps.onStaleSurface?.({ userId: input.userId, surface: "virtual_accounts.account_name" });
  }

  deps.onStaleSurface?.({ userId: input.userId, surface: "virtual_cards.name_on_card" });

  await deps.resync?.({ userId: input.userId, tier: input.kycTier ?? 0 });

  return { applied: true, wallet };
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
