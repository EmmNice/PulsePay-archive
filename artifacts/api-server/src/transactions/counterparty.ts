import { and, eq, inArray, sql } from "drizzle-orm";

import { db } from "../db.js";
import { bankTransfers, transactionOrigins, transactions, users, wallets } from "@workspace/db";
import { isInternalReference, sanitizeCustomerNote } from "./customerFacing.js";
import { customerReference, referenceDate } from "./customerReference.js";
import { sanitizeProductTitle } from "../bills/productTitle.js";
import { bankLogoUrl } from "../billers/bankLogo.js";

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
  /** The other side is a PulsePay customer — by the internal rail, or proven on the bank rail. */
  isPulsePay?: boolean;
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
      if (name) out.set(txId, { name, bank: "PulsePay", isPulsePay: true });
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

  await applyRecordedOrigins(rows, myWalletId, out);

  return { counterparties: out, publicReferences: publicRefByTx };
}

/**
 * Origins recorded when the money moved (transactions/inboundOrigin.ts). Scoped to the wallet's
 * owner in SQL, so a row id cannot be used to read someone else's sender.
 */
async function applyRecordedOrigins(
  rows: readonly CounterpartySource[],
  myWalletId: number,
  out: Map<number, Counterparty>,
): Promise<void> {
  const ids = rows.map((r) => r.id).filter((id) => Number.isSafeInteger(id));
  if (!ids.length) return;

  const origins = await db
    .select({
      transactionId: transactionOrigins.transactionId,
      peerKind: transactionOrigins.peerKind,
      peerUserId: transactionOrigins.peerUserId,
      peerName: transactionOrigins.peerName,
      peerBank: transactionOrigins.peerBank,
      peerAccountLast4: transactionOrigins.peerAccountLast4,
    })
    .from(transactionOrigins)
    .where(
      and(
        inArray(transactionOrigins.transactionId, ids),
        sql`${transactionOrigins.userId} = (SELECT user_id FROM wallets WHERE id = ${myWalletId})`,
      ),
    )
    .catch((err: any) => {
      console.warn(`[Counterparty] could not read transaction origins: ${err?.message}`);
      return [] as {
        transactionId: number;
        peerKind: string;
        peerUserId: string | null;
        peerName: string | null;
        peerBank: string | null;
        peerAccountLast4: string | null;
      }[];
    });
  if (!origins.length) return;

  const peerIds = [...new Set(origins.map((o) => o.peerUserId).filter((id): id is string => !!id))];
  const nameByUser = new Map<string, string | null>();
  if (peerIds.length) {
    const people = await db
      .select({ id: users.id, firstName: users.firstName, lastName: users.lastName })
      .from(users)
      .where(inArray(users.id, peerIds))
      .catch(() => [] as { id: string; firstName: string | null; lastName: string | null }[]);
    for (const p of people) nameByUser.set(p.id, fullNameOf(p));
  }

  for (const o of origins) {
    const masked = o.peerAccountLast4 ? `••••${o.peerAccountLast4}` : null;
    if (o.peerKind === "pulsepay") {
      out.set(o.transactionId, {
        name: (o.peerUserId && nameByUser.get(o.peerUserId)) || "PulsePay user",
        bank: "PulsePay",
        accountNumber: masked,
        isPulsePay: true,
      });
    } else if (!out.has(o.transactionId) && (o.peerName || o.peerBank)) {
      out.set(o.transactionId, { name: o.peerName, bank: o.peerBank, accountNumber: masked });
    }
  }
}

/** "(Glo)" from "Airtime top-up (Glo) for 0915…": the network a bill purchase was for. */
function networkInNote(note: string | null | undefined): string | null {
  return /\(([^)]+)\)/.exec(String(note ?? ""))?.[1]?.trim() || null;
}

/**
 * Bill refunds that do not name their network ("Refund: airtime #43 was not confirmed…"), keyed by
 * row id, with the network read from the purchase they refund (REFUND-<id>). The app picks the
 * network's logo from the note, so without this the refund had no logo to show.
 */
async function refundNetworks(rows: readonly CounterpartySource[]): Promise<Map<number, string>> {
  const wanted = new Map<number, number>();
  for (const row of rows) {
    if (String((row as any).type ?? "") !== "bill_refund" || networkInNote(row.note)) continue;
    const m = /^REFUND-(\d+)$/.exec(String(row.gatewayTransactionReference ?? ""));
    if (m) wanted.set(row.id, Number(m[1]));
  }
  const out = new Map<number, string>();
  if (wanted.size === 0) return out;
  const originals = await db
    .select({ id: transactions.id, note: transactions.note })
    .from(transactions)
    .where(inArray(transactions.id, [...new Set(wanted.values())]));
  const byId = new Map(originals.map((o) => [o.id, networkInNote(o.note)]));
  for (const [rowId, originalId] of wanted) {
    const network = byId.get(originalId);
    if (network) out.set(rowId, network);
  }
  return out;
}

function withRefundNetwork(note: string, network: string): string {
  return note.replace(/^((?:Auto-)?[Rr]efund: [^#(]+?)\s*(#|$)/, `$1 (${network}) $2`).trim();
}

export async function withCounterparties<T extends CounterpartySource>(
  rows: readonly T[],
  myWalletId: number,
): Promise<(T & {
  counterpartyName?: string | null;
  counterpartyBank?: string | null;
  counterpartyBankLogoUrl?: string | null;
  counterpartyAccountNumber?: string | null;
  counterpartyIsPulsePay?: boolean;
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
  const refundNetwork = await refundNetworks(rows).catch(() => new Map<number, string>());

  return rows.map((row) => {
    const c = enriched.counterparties.get(row.id);
    const publicReference = enriched.publicReferences.get(row.id);

    let referenceOverride: { gatewayTransactionReference?: string | null } = {};
    if (publicReference) referenceOverride = { gatewayTransactionReference: publicReference };
    else if (isInternalReference(row.gatewayTransactionReference))
      referenceOverride = { gatewayTransactionReference: null };
    const hasReferenceOverride = "gatewayTransactionReference" in referenceOverride;

    const network = refundNetwork.get(row.id);
    // "Refund: airtime #43 …" → "Refund: airtime (Glo) #43 …", for display only; the row is unchanged.
    const sanitized = sanitizeCustomerNote(row.note);
    const cleanNote = network && sanitized ? withRefundNetwork(sanitized, network) : sanitized;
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
        walletReference: (row as any).walletTransactionReference ?? null,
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
            ...(c.bank && !c.isPulsePay ? { counterpartyBankLogoUrl: bankLogoUrl({ name: c.bank }) } : {}),
            ...(c.accountNumber !== undefined
              ? { counterpartyAccountNumber: c.accountNumber }
              : {}),
            ...(c.isPulsePay ? { counterpartyIsPulsePay: true } : {}),
          }
        : {}),
    };
  });
}
