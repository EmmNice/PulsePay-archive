import { and, eq, inArray } from "drizzle-orm";

import { db } from "../db.js";
import { bankTransfers, users, wallets } from "@workspace/db";
import { isInternalReference, sanitizeCustomerNote } from "./customerFacing.js";
import { customerReference, referenceDate } from "./customerReference.js";
import { sanitizeProductTitle } from "../bills/productTitle.js";

export interface CounterpartySource {
  id: number;
  type?: string | null;
  fromWalletId?: number | null;
  toWalletId?: number | null;
  gatewayTransactionReference?: string | null;
  note?: string | null;
  createdAt?: Date | string | null;
}

export interface Counterparty {
  name: string | null;
  bank?: string | null;
  accountNumber?: string | null;
}

const WALLET_TO_WALLET = new Set(["transfer_out", "transfer_in"]);

export function bankTransferIdFrom(reference: string | null | undefined): number | null {
  const m = /^PP-XFER-(\d+)$/.exec(String(reference ?? "").trim());
  if (!m) return null;
  const id = Number(m[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function counterpartyWalletId(
  tx: CounterpartySource,
  myWalletId: number,
): number | null {
  const type = String(tx.type ?? "").trim().toLowerCase();
  const from = tx.fromWalletId ?? null;
  const to = tx.toWalletId ?? null;

  if (type === "transfer_out") return to !== null && to !== myWalletId ? to : null;
  if (type === "transfer_in") return from !== null && from !== myWalletId ? from : null;

  if (from === myWalletId) return to !== null && to !== myWalletId ? to : null;
  if (to === myWalletId) return from !== null && from !== myWalletId ? from : null;
  return null;
}

export function fullNameOf(
  user: { firstName?: string | null; lastName?: string | null } | null | undefined,
): string | null {
  const parts = [user?.firstName, user?.lastName]
    .map((p) => String(p ?? "").trim())
    .filter(Boolean);
  return parts.length ? parts.join(" ") : null;
}

export async function resolveCounterparties(
  rows: readonly CounterpartySource[],
  myWalletId: number,
): Promise<Map<number, Counterparty>> {
  return (await resolveCounterpartiesAndReferences(rows, myWalletId)).counterparties;
}

export async function resolveCounterpartiesAndReferences(
  rows: readonly CounterpartySource[],
  myWalletId: number,
): Promise<{ counterparties: Map<number, Counterparty>; publicReferences: Map<number, string> }> {
  const out = new Map<number, Counterparty>();
  const publicRefByTx = new Map<number, string>();
  if (!rows.length) return { counterparties: out, publicReferences: publicRefByTx };

  const walletIdByTx = new Map<number, number>();
  for (const tx of rows) {
    const type = String(tx.type ?? "").trim().toLowerCase();
    if (!WALLET_TO_WALLET.has(type)) continue;
    const other = counterpartyWalletId(tx, myWalletId);
    if (other !== null) walletIdByTx.set(tx.id, other);
  }

  if (walletIdByTx.size) {
    const wanted = [...new Set(walletIdByTx.values())];
    const people = await db
      .select({
        walletId: wallets.id,
        firstName: users.firstName,
        lastName: users.lastName,
      })
      .from(wallets)
      .innerJoin(users, eq(users.id, wallets.userId))
      .where(inArray(wallets.id, wanted))
      .catch((err: any) => {
        console.warn(`[Counterparty] could not resolve transfer counterparties: ${err?.message}`);
        return [] as { walletId: number; firstName: string | null; lastName: string | null }[];
      });

    const nameByWallet = new Map<number, string | null>();
    for (const p of people) nameByWallet.set(p.walletId, fullNameOf(p));

    for (const [txId, walletId] of walletIdByTx) {
      const name = nameByWallet.get(walletId) ?? null;
      if (name) out.set(txId, { name, bank: "PulsePay" });
    }
  }

  const transferIdByTx = new Map<number, number>();
  for (const tx of rows) {
    const id = bankTransferIdFrom(tx.gatewayTransactionReference);
    if (id !== null) transferIdByTx.set(tx.id, id);
  }

  if (transferIdByTx.size) {
    const wanted = [...new Set(transferIdByTx.values())];
    const details = await db
      .select({
        id: bankTransfers.id,
        name: bankTransfers.recipientAccountName,
        bank: bankTransfers.recipientBankName,
        accountNumber: bankTransfers.recipientAccountNumber,
        publicReference: bankTransfers.publicReference,
      })
      .from(bankTransfers)
      .where(inArray(bankTransfers.id, wanted))
      .catch((err: any) => {
        console.warn(`[Counterparty] could not resolve bank transfers: ${err?.message}`);
        return [] as {
          id: number;
          name: string;
          bank: string;
          accountNumber: string;
          publicReference: string | null;
        }[];
      });

    const byId = new Map(details.map((d) => [d.id, d]));
    for (const [txId, transferId] of transferIdByTx) {
      const d = byId.get(transferId);
      const publicReference = String(d?.publicReference ?? "").trim() || null;
      if (publicReference) publicRefByTx.set(txId, publicReference);

      const name = String(d?.name ?? "").trim();
      if (!name) continue;
      out.set(txId, {
        name,
        bank: String(d?.bank ?? "").trim() || null,
        accountNumber: String(d?.accountNumber ?? "").trim() || null,
      });
    }
  }

  return { counterparties: out, publicReferences: publicRefByTx };
}

export async function withCounterparties<T extends CounterpartySource>(
  rows: readonly T[],
  myWalletId: number,
): Promise<(T & {
  counterpartyName?: string | null;
  counterpartyBank?: string | null;
  counterpartyAccountNumber?: string | null;
  displayTitle?: string;
  customerReference?: string;
})[]> {
  const enriched = await resolveCounterpartiesAndReferences(rows, myWalletId).catch((err: any) => {
    console.warn(`[Counterparty] enrichment failed, serving raw rows: ${err?.message}`);
    return {
      counterparties: new Map<number, Counterparty>(),
      publicReferences: new Map<number, string>(),
    };
  });

  return rows.map((row) => {
    const c = enriched.counterparties.get(row.id);
    const publicReference = enriched.publicReferences.get(row.id);

    let referenceOverride: { gatewayTransactionReference?: string | null } = {};
    if (publicReference) referenceOverride = { gatewayTransactionReference: publicReference };
    else if (isInternalReference(row.gatewayTransactionReference))
      referenceOverride = { gatewayTransactionReference: null };
    const hasReferenceOverride = "gatewayTransactionReference" in referenceOverride;

    const cleanNote = sanitizeCustomerNote(row.note);
    const noteOverride =
      row.note && cleanNote !== row.note ? { note: cleanNote } : {};

    const displayTitle = sanitizeProductTitle(cleanNote);
    const titleOverride = displayTitle && displayTitle !== cleanNote ? { displayTitle } : {};

    const referenceForDisplay = hasReferenceOverride
      ? referenceOverride.gatewayTransactionReference
      : row.gatewayTransactionReference;
    const customerReferenceOverride = {
      customerReference: customerReference({
        reference: referenceForDisplay,
        transactionId: row.id,
        at: referenceDate(row.createdAt),
      }),
    };

    return {
      ...row,
      ...referenceOverride,
      ...customerReferenceOverride,
      ...noteOverride,
      ...titleOverride,
      ...(c
        ? {
            counterpartyName: c.name,
            ...(c.bank !== undefined ? { counterpartyBank: c.bank } : {}),
            ...(c.accountNumber !== undefined
              ? { counterpartyAccountNumber: c.accountNumber }
              : {}),
          }
        : {}),
    };
  });
}
