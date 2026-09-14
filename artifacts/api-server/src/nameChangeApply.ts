/**
 * Writing a name change to every surface that holds a name.
 *
 * Shared by the two callers that apply a name, for the reason the surfaces were wrong in
 * the first place: `users` was updated in one place, `virtual_accounts` in another, and the
 * `all_accounts` blob in neither. Three writers meant three different answers to "what is
 * this customer called", and the one a stranger sees before sending money was the one
 * nobody maintained.
 *
 * ── The two callers, and why they are different ──────────────────────────────────
 *
 * 1. An approved `profile_change_requests` row. 9PSB have ALREADY amended the wallet — an
 *    operator only approves after 9PSB confirm — so the name is applied immediately and the
 *    wallet name is mirrored from what 9PSB actually hold.
 *
 * 2. The one-time `allowNameEdit` grant, applied an hour later by nameChangePromoter.ts.
 *    Nobody has told 9PSB anything, so there is no provider-held name to mirror and the
 *    wallet keeps the name the bank still answers with.
 *
 * ── Why the wallet name is MIRRORED and never composed ───────────────────────────
 *
 * `virtual_accounts.account_name` is the answer to an account-name enquiry, and that enquiry
 * is answered by 9PSB, not by us. Composing our own `First Last` into that column — which is
 * what this code used to do — produces a value that disagrees with the bank in wording and
 * in word order, and psb-account-name-source.test.ts already documents why that is a bug
 * rather than a formatting choice. So the only value ever written here is a string 9PSB
 * gave us.
 *
 * The corollary is that the column can legitimately stay on the old name after a rename:
 * if 9PSB have not amended it, that IS the truth, and overwriting it with our optimistic
 * version would tell the customer their funding screen shows something payers will not see.
 */

import { and, eq } from "drizzle-orm";
import { users, virtualAccounts } from "@workspace/db";
import { db as defaultDb } from "./db";
import type { NameTriple } from "./nameChangeSchedule";
import { cancelNamePatch } from "./nameChangeSchedule";

type Database = typeof defaultDb;

/**
 * The `users` patch that applies a name NOW and leaves nothing scheduled.
 *
 * `cancelNamePatch()` is included rather than assumed-absent: an approval can land on a row
 * that already has a pending change armed from the self-serve path, and leaving that armed
 * would let the older intention overwrite this one an hour later.
 */
export function applyNamePatch(name: NameTriple, now: Date = new Date()): Record<string, unknown> {
  return {
    firstName: name.firstName,
    middleName: name.middleName,
    lastName: name.lastName,
    ...cancelNamePatch(),
    updatedAt: now,
  };
}

/**
 * The `all_accounts` JSON with the named account's `accountName` replaced.
 *
 * Returns `null` when there is nothing to change — unparseable JSON, no matching account, or
 * the value is already correct. A null means "do not issue an UPDATE", which keeps the
 * caller from writing a column it has not actually changed.
 *
 * Unparseable input is deliberately left alone rather than replaced with a freshly built
 * array. The blob is legacy-shaped for older rows (the Monnify era wrote several collection
 * banks into it) and rebuilding it here would discard data this function does not understand.
 */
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
  /** Did `account_name` need changing? */
  columnUpdated: boolean;
  /** Did the `all_accounts` blob need changing? */
  blobUpdated: boolean;
}

/**
 * Point `virtual_accounts` at the name 9PSB actually hold, for ONE wallet.
 *
 * Scoped to a single `account_number` rather than every row belonging to the customer. The
 * previous version updated them all, which meant a 9PSB confirmation also rewrote the name
 * on retired legacy rows that 9PSB have never heard of — rows kept deliberately as financial
 * evidence of what an account was called at the time it was used.
 */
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

  /*
   * One statement for both. The column and the blob are two renderings of the same fact, and
   * a crash between two separate updates would leave them disagreeing — which is the exact
   * condition that made the original bug invisible: the blob held the provider's name while
   * the column every screen reads held ours.
   */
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
  /** Enqueued only after the name is written, so the worker cannot read the old one. */
  resync?(input: { userId: string; tier: number }): Promise<void> | void;
  /** Reports a surface that still holds the old name and cannot be fixed by a write. */
  onStaleSurface?(input: { userId: string; surface: string }): void;
}

export interface ApplyNameNowResult {
  applied: boolean;
  wallet: MirrorWalletNameResult;
}

/**
 * Apply an approved name immediately, and mirror the wallet name 9PSB confirmed.
 *
 * Ordering is load-bearing and is the same trap the promoter documents: the card KYC
 * re-sync reads the `users` row later, in a worker, so it must be enqueued AFTER the write.
 * Enqueued before, it pushes the OLD name to the issuer and considers itself done.
 */
export async function applyNameChangeNow(
  input: {
    userId: string;
    name: NameTriple;
    kycTier?: number | null;
    /** 9PSB's exact `wallet_enquiry` name, or null when there is nothing confirmed. */
    providerHeldName?: string | null;
    accountNumber?: string | null;
    /**
     * Other `users` columns the caller wants written in the SAME statement — the approved
     * date of birth, and spending the one-time `allowNameEdit` grant.
     *
     * Merged here rather than issued as a second UPDATE so that a name change and the
     * clearing of the grant that would allow another one cannot end up half applied.
     */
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
    /*
     * Non-fatal, and reported rather than swallowed. If this fails the customer's name is
     * still correct everywhere that reads `users`; what is wrong is the one column a payer
     * sees, and that needs an operator to know about it — silence here is how 1100090640
     * stayed wrong for a week.
     */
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
    /*
     * No confirmed provider name, so the wallet still answers with the old one. Applying the
     * name to `users` is still correct — it is what the customer is called — but the funding
     * screen and any name enquiry will disagree until 9PSB amend it.
     */
    deps.onStaleSurface?.({ userId: input.userId, surface: "virtual_accounts.account_name" });
  }

  /*
   * The embossed card name is a provider limit, not an omission: `virtual_cards.name_on_card`
   * is what was sent to the issuer when the card was made, and only a reissue changes it.
   */
  deps.onStaleSurface?.({ userId: input.userId, surface: "virtual_cards.name_on_card" });

  await deps.resync?.({ userId: input.userId, tier: input.kycTier ?? 0 });

  return { applied: true, wallet };
}

/** The complete intended name, given a partial patch over the row as it stands. */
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
